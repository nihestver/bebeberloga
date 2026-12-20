// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Хост стенда: раздаёт окно участника, держит агентов MLS и связывает их с окнами,
// запускает локальный LiveKit. Окна — Electron или Chromium без экрана — для хоста одинаковы.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { PeerConfig } from "../shared/config";
import { CallAgent, type AgentOptions } from "./agent";
import { APP_ROOT } from "./mls";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
};

export interface Proc {
  pid: number;
  type: string;
  cpuSeconds: number;
  memoryMb: number;
  peer?: string;
}

export class Peer {
  readonly id: string;
  agent: CallAgent | undefined;
  private ws: WebSocket | undefined;
  private n = 0;
  private calls = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  readonly ready: Promise<void>;
  private onReady!: () => void;
  room = "";

  constructor(id: string) {
    this.id = id;
    this.ready = new Promise((r) => (this.onReady = r));
  }

  attach(ws: WebSocket): void {
    this.ws = ws;
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as
        | { t: "ready" }
        | { t: "join"; encryptor: string }
        | { t: "leave" }
        | { t: "watch"; device: string; encryptor: string }
        | { t: "result"; n: number; value?: unknown; error?: string };
      if (m.t === "ready") this.onReady();
      else if (m.t === "join") this.agent?.join(this.room, m.encryptor);
      else if (m.t === "leave") this.agent?.leave();
      else if (m.t === "watch") this.agent?.watch(m.device, m.encryptor);
      else {
        const c = this.calls.get(m.n);
        this.calls.delete(m.n);
        if (m.error !== undefined) c?.fail(new Error(`${this.id}: ${m.error}`));
        else c?.ok(m.value);
      }
    });
    ws.on("close", () => {
      for (const c of this.calls.values()) c.fail(new Error(`${this.id}: окно закрылось`));
      this.calls.clear();
    });
  }

  call<T>(method: string, arg?: unknown): Promise<T> {
    const n = ++this.n;
    return new Promise<T>((ok, fail) => {
      const timer = setTimeout(() => {
        this.calls.delete(n);
        fail(new Error(`${this.id}: ${method} не ответил за 40 с`));
      }, 40_000);
      this.calls.set(n, {
        ok: (v) => (clearTimeout(timer), ok(v as T)),
        fail: (e) => (clearTimeout(timer), fail(e)),
      });
      this.ws?.send(JSON.stringify({ t: "call", n, method, arg }));
    });
  }

  async prepare(cfg: PeerConfig, dsUrl: string, agent: AgentOptions = {}): Promise<void> {
    this.room = cfg.room;
    this.agent = new CallAgent(this.id, agent);
    this.agent.on("key", (e) => this.ws?.send(JSON.stringify({ t: "keys", e })));
    await this.agent.connect(dsUrl);
    await this.call("prepare", cfg);
  }
}

export class Host {
  readonly peers = new Map<string, Peer>();
  procs: Proc[] = [];
  private electronWs: WebSocket | undefined;
  private server: Server | undefined;
  port = 0;

  async start(): Promise<void> {
    const root = join(APP_ROOT, "dist", "page");
    const srv = createServer((req, res) => {
      const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/"));
      const file = join(root, path);
      if (!file.startsWith(root) || !existsSync(file)) return void res.writeHead(404).end();
      res.writeHead(200, {
        "content-type": MIME[extname(file)] ?? "application/octet-stream",
        "cache-control": "no-store",
        // изоляция источника: часы в окне и worker-ах с шагом 5 мкс вместо 100
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
      });
      createReadStream(file).pipe(res);
    });
    const wss = new WebSocketServer({
      server: srv,
      maxPayload: 64 << 20,
      // этим каналом идут ключи: чужой странице в браузере он не открывается. У Electron Origin нет
      verifyClient: ({ origin }: { origin?: string }) =>
        !origin || origin === `http://127.0.0.1:${this.port}`,
    });
    wss.on("connection", (ws, req) => {
      ws.on("error", () => ws.terminate());
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/electron") {
        this.electronWs = ws;
        ws.on("message", (raw) => (this.procs = JSON.parse(String(raw)) as Proc[]));
        return;
      }
      this.peers.get(url.searchParams.get("id") ?? "")?.attach(ws);
    });
    await new Promise<void>((done) => srv.listen(0, "127.0.0.1", done));
    this.server = srv;
    this.port = (srv.address() as { port: number }).port;
  }

  /** Новое окно участника; адрес открывает Electron или Chromium. */
  expect(id: string): { peer: Peer; url: string } {
    const peer = new Peer(id);
    this.peers.set(id, peer);
    return { peer, url: `http://127.0.0.1:${this.port}/peer.html?id=${id}` };
  }

  electron(m: { open?: { id: string; url: string }[]; close?: string[]; quit?: true }): void {
    this.electronWs?.send(JSON.stringify(m));
  }
  get electronReady(): boolean {
    return this.electronWs !== undefined;
  }

  stop(): void {
    for (const p of this.peers.values()) p.agent?.close();
    this.electron({ quit: true });
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

export interface Sfu {
  port: number;
  apiKey: string;
  apiSecret: string;
  pid: number | undefined;
  stop(): Promise<void>;
}

export interface SfuOptions {
  port?: number;
  udpPort?: number;
  tcpPort?: number;
  nodeIp?: string;
  bind?: string;
  /** Функциональные проверки: LiveKit в контейнере, в его сети можно включить потери. */
  docker?: boolean;
  turn?: {
    host: string;
    port: number;
    protocol: "udp" | "tls";
    username: string;
    credential: string;
  }[];
}

export const SFU_CONTAINER = "s2-livekit";

const portOpen = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), done(true)));
    s.once("error", () => done(false));
  });

/** Настройки LiveKit в YAML (JSON — его подмножество). */
export function sfuConfig(o: SfuOptions, apiKey: string, apiSecret: string): string {
  return JSON.stringify({
    port: o.port ?? 7880,
    bind_addresses: [o.bind ?? "127.0.0.1"],
    rtc: {
      udp_port: o.udpPort ?? 7882,
      tcp_port: o.tcpPort ?? 7881,
      node_ip: o.nodeIp ?? "127.0.0.1",
      use_external_ip: false,
      enable_loopback_candidate: !o.docker && (o.nodeIp ?? "127.0.0.1") === "127.0.0.1",
      ...(o.turn ? { turn_servers: o.turn } : {}),
    },
    keys: { [apiKey]: apiSecret },
    logging: { level: "info" },
  });
}

export async function startSfu(o: SfuOptions = {}): Promise<Sfu> {
  const port = o.port ?? 7880;
  // сервер предыдущего прогона может ещё закрывать порт
  for (let i = 0; await portOpen(port); i++) {
    if (i === 100) throw new Error(`порт ${port} занят`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const bin = join(
    APP_ROOT,
    "bin",
    process.platform === "win32" ? "livekit-server.exe" : "livekit-server",
  );
  if (!o.docker && !existsSync(bin))
    throw new Error("нет bin/livekit-server: выполни just livekit");
  const apiKey = `s2${randomBytes(6).toString("hex")}`;
  const apiSecret = randomBytes(32).toString("hex");
  const dir = mkdtempSync(join(tmpdir(), "s2-"));
  const file = join(dir, "livekit.yaml");
  writeFileSync(file, sfuConfig(o.docker ? { ...o, bind: "0.0.0.0" } : o, apiKey, apiSecret), {
    mode: 0o600,
  });
  const inDocker = ["run", "--rm", "--name", SFU_CONTAINER, "-p", `127.0.0.1:${port}:${port}`];
  inDocker.push("-p", "127.0.0.1:7882:7882/udp", "-v", `${file}:/livekit.yaml:ro`);
  inDocker.push("livekit/livekit-server:v1.13.11", "--config", "/livekit.yaml");
  const proc: ChildProcess = spawn(
    o.docker ? "docker" : bin,
    o.docker ? inDocker : ["--config", file],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  const keep = (d: Buffer): void => void (log = (log + d.toString()).slice(-20_000));
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  for (let i = 0; i < 100 && !(await portOpen(port)); i++) {
    if (proc.exitCode !== null) throw new Error(`LiveKit завершился: ${log.slice(-1500)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port,
    apiKey,
    apiSecret,
    pid: proc.pid,
    stop: async () => {
      const gone = new Promise((done) => proc.once("exit", done));
      if (proc.exitCode === null && proc.kill()) await gone;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
