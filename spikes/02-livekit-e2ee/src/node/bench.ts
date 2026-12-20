// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Стенд для прогонов: LiveKit, DS, окна Electron и участники в Chromium без экрана.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { DEFAULTS, type CryptoStats, type PeerConfig, type TapFrame } from "../shared/config";
import type { AgentOptions } from "./agent";
import { DeliveryService } from "./ds";
import { Host, startSfu, type Peer, type Sfu, type SfuOptions } from "./host";
import { APP_ROOT } from "./mls";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface PeerStats {
  at: number;
  marks: Record<string, number>;
  audio: Record<
    string,
    {
      first: number | null;
      gaps: { at: number; ms: number }[];
      concealedMs: number;
      concealments: number;
    }
  >;
  video: Record<
    string,
    {
      first: number | null;
      frames: number;
      stalls: { at: number; ms: number }[];
      lat: number[];
      sizes: Record<string, number>;
    }
  >;
  recv: Record<string, Record<string, never>[]>;
  sent: Record<string, Record<string, never>[]>;
  path: { rtt: number; local: Record<string, never>; remote: Record<string, never> }[];
  speakers: number;
  senders: { kind: string; codec: string; packetsSent: number }[];
  events: string[];
  worker?: {
    tracks: CryptoStats[];
    taps: TapFrame[];
    overruns: number;
    slots: number;
    lateMax: number;
  };
}

/** Chromium из кэша Playwright; свой путь — S2_CHROMIUM. */
function chromiumPath(): string {
  if (process.env.S2_CHROMIUM) return process.env.S2_CHROMIUM;
  const cache =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Caches", "ms-playwright")
      : process.platform === "win32"
        ? join(process.env.LOCALAPPDATA ?? "", "ms-playwright")
        : join(homedir(), ".cache", "ms-playwright");
  const dirs = existsSync(cache)
    ? readdirSync(cache)
        .filter((d) => d.startsWith("chromium_headless_shell-"))
        .sort()
    : [];
  for (const d of dirs.reverse())
    for (const sub of readdirSync(join(cache, d)).filter((x) =>
      x.startsWith("chrome-headless-shell"),
    )) {
      const bin = join(
        cache,
        d,
        sub,
        process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell",
      );
      if (existsSync(bin)) return bin;
    }
  throw new Error("нет Chromium: npx playwright-core install chromium-headless-shell");
}

export interface BenchOptions {
  sfu?: SfuOptions;
  /** Адрес удалённого стенда (ws://адрес:порт): LiveKit и DS там, здесь только участники. */
  remote?: string;
  commitMinIntervalMs?: number;
}

export class Bench {
  host = new Host();
  sfu: Sfu | undefined;
  ds: DeliveryService | undefined;
  private browser: Browser | undefined;
  private electron: ChildProcess | undefined;
  private o: BenchOptions;
  base = "";
  private roomN = 0;
  chromiumVersion = "";

  constructor(o: BenchOptions = {}) {
    this.o = o;
  }

  async start(): Promise<void> {
    await this.host.start();
    if (this.o.remote) this.base = this.o.remote;
    else {
      this.sfu = await startSfu(this.o.sfu);
      this.ds = new DeliveryService({
        port: 18080,
        bind: "127.0.0.1",
        sfuPort: this.sfu.port,
        apiKey: this.sfu.apiKey,
        apiSecret: this.sfu.apiSecret,
        ...(this.o.commitMinIntervalMs !== undefined
          ? { commitMinIntervalMs: this.o.commitMinIntervalMs }
          : {}),
      });
      await this.ds.start();
      this.base = "ws://127.0.0.1:18080";
    }
  }

  private async chrome(): Promise<Browser> {
    this.browser ??= await chromium.launch({
      executablePath: chromiumPath(),
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
      ],
    });
    this.chromiumVersion = this.browser.version();
    return this.browser;
  }

  private async startElectron(): Promise<void> {
    if (this.electron) return;
    const env: NodeJS.ProcessEnv = { ...process.env, S2_HOST: `ws://127.0.0.1:${this.host.port}` };
    delete env.ELECTRON_RUN_AS_NODE;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bin = require("electron") as unknown as string;
    const extra = (process.env.S2_ELECTRON_ARGS ?? "").split(" ").filter(Boolean);
    this.electron = spawn(bin, [...extra, APP_ROOT], {
      env,
      stdio: ["ignore", "ignore", process.env.S2_DEBUG ? "inherit" : "ignore"],
    });
    for (let i = 0; i < 200 && !this.host.electronReady; i++) await sleep(100);
    if (!this.host.electronReady) throw new Error("Electron не подключился");
  }

  room(): string {
    return `s2-${process.pid}-${++this.roomN}`;
  }

  config(room: string, c: Partial<PeerConfig>): PeerConfig {
    return { ...DEFAULTS, room, sfuUrl: this.base, ...c };
  }

  async open(
    kind: "electron" | "headless",
    id: string,
    cfg: PeerConfig,
    agent: AgentOptions = {},
  ): Promise<Peer> {
    const { peer, url } = this.host.expect(id);
    if (kind === "electron") {
      await this.startElectron();
      this.host.electron({ open: [{ id, url }] });
    } else {
      const page = await (await this.chrome()).newPage({ viewport: { width: 1300, height: 900 } });
      page.on("pageerror", (e) => console.error(`${id}: ${e.message}`));
      await page.goto(url);
      (peer as Peer & { close?: () => Promise<void> }).close = () => page.context().close();
    }
    await peer.ready;
    const key = this.o.remote && process.env.S2_DS_KEY ? `/${process.env.S2_DS_KEY}` : "";
    await peer.prepare(cfg, `${this.base}/ds${key}`, agent);
    return peer;
  }

  async close(peers: Peer[]): Promise<void> {
    for (const p of peers) {
      await p.call("leave").catch(() => undefined);
      p.agent?.close();
      const close = (p as Peer & { close?: () => Promise<void> }).close;
      if (close) await close().catch(() => undefined);
      else this.host.electron({ close: [p.id] });
      this.host.peers.delete(p.id);
    }
  }

  async stop(): Promise<void> {
    this.host.stop();
    await this.browser?.close();
    this.electron?.kill();
    this.ds?.stop();
    await this.sfu?.stop();
  }
}

export const stats = (p: Peer, reset = false): Promise<PeerStats> =>
  p.call<PeerStats>("stats", reset);

export async function until(
  what: string,
  f: () => boolean | Promise<boolean>,
  ms = 15_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await sleep(50);
  }
}

/** Все слышат (и видят) всех. */
export async function settled(
  peers: Peer[],
  video: boolean,
  cameras = peers.length,
): Promise<void> {
  await until(
    "все слышат и видят всех",
    async () => {
      const all = await Promise.all(peers.map((p) => stats(p)));
      return all.every(
        (s) =>
          Object.values(s.audio).filter((a) => a.first !== null).length >= peers.length - 1 &&
          (!video || Object.values(s.video).filter((v) => v.first !== null).length >= cameras - 1),
      );
    },
    30_000,
  );
}
