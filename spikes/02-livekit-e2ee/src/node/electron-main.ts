// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Electron. С S2_HOST — только окна: их открывает и ими командует прогон (run.ts).
// Без него — ручной режим: три окна в одном звонке, хост, DS и LiveKit в этом же процессе.

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { app, BrowserWindow, session } from "electron";
import { WebSocket } from "ws";
import { DEFAULTS, type PeerConfig } from "../shared/config";
import { DeliveryService } from "./ds";
import { Host, startSfu, type Proc, type Sfu } from "./host";

for (const s of [
  "disable-renderer-backgrounding",
  "disable-backgrounding-occluded-windows",
  "disable-background-timer-throttling",
])
  app.commandLine.appendSwitch(s);
// настоящий микрофон стенд не открывает никогда
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const windows = new Map<string, BrowserWindow>();

function open(id: string, url: string): void {
  const i = windows.size;
  const win = new BrowserWindow({
    width: 780,
    height: 620,
    x: 20 + (i % 3) * 500,
    y: 40 + (i % 3) * 60,
    title: `S2 ${id}`,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.on("render-process-gone", (_, d) => console.error(`${id}: ${d.reason}`));
  void win.loadURL(url);
  windows.set(id, win);
  win.on("closed", () => windows.delete(id));
}

function procs(): Proc[] {
  const owner = new Map<number, string>();
  for (const [id, w] of windows)
    if (!w.isDestroyed()) owner.set(w.webContents.getOSProcessId(), id);
  return app.getAppMetrics().map((m) => ({
    pid: m.pid,
    type: m.type,
    cpuSeconds: m.cpu.cumulativeCPUUsage ?? 0,
    memoryMb: Math.round(m.memory.workingSetSize / 1024),
    ...(owner.has(m.pid) ? { peer: owner.get(m.pid) as string } : {}),
  }));
}

function remote(host: string): void {
  const ws = new WebSocket(`${host}/electron`);
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw)) as Parameters<Host["electron"]>[0];
    for (const w of m.open ?? []) open(w.id, w.url);
    for (const id of m.close ?? []) windows.get(id)?.destroy();
    if (m.quit) app.exit(0);
  });
  ws.on("open", () => setInterval(() => ws.send(JSON.stringify(procs())), 500));
  ws.on("close", () => app.exit(0));
  ws.on("error", () => app.exit(1));
}

let sfu: Sfu | undefined;
async function manual(): Promise<void> {
  sfu = await startSfu();
  const ds = new DeliveryService({
    port: 18080,
    bind: "127.0.0.1",
    sfuPort: sfu.port,
    apiKey: sfu.apiKey,
    apiSecret: sfu.apiSecret,
  });
  await ds.start();
  const host = new Host();
  await host.start();
  const cfg: PeerConfig = {
    ...DEFAULTS,
    room: "s2-manual",
    sfuUrl: "ws://127.0.0.1:18080",
    video: { codec: "vp8", simulcast: true, width: 1280, height: 720, fps: 30, kbps: 1700 },
  };
  for (const id of ["p1", "p2", "p3"]) {
    const { peer, url } = host.expect(id);
    open(id, url);
    await peer.ready;
    await peer.prepare(cfg, "ws://127.0.0.1:18080/ds");
    await peer.call("join");
  }
  console.log("звонок на три окна идёт; закрой окна, чтобы выйти");
}

app.on("window-all-closed", () => {
  if (!process.env.S2_HOST) app.quit();
});
app.on("quit", () => void sfu?.stop());
/** Сертификат TURN на стенде самоподписанный: принимается только он, остальное проверяется как обычно. */
function pinTurnCertificate(file: string): void {
  const pinned = new X509Certificate(readFileSync(file)).fingerprint256;
  session.defaultSession.setCertificateVerifyProc((request, done) =>
    done(new X509Certificate(request.certificate.data).fingerprint256 === pinned ? 0 : -3),
  );
}

void app.whenReady().then(() => {
  if (process.env.S2_TURN_CERT) pinTurnCertificate(process.env.S2_TURN_CERT);
  if (process.env.S2_HOST) return remote(process.env.S2_HOST);
  return manual().catch((e: unknown) => {
    console.error(e);
    app.exit(1);
  });
});
