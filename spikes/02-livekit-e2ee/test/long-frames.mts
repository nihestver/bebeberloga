// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Долгий звонок в сжатом времени: через настоящий cryptor.worker проходят все кадры звонка за
// S2_HOURS часов — звук 50 кадров/с и видео 30 кадров/с, туда и обратно. Часы worker-а подменены,
// поэтому сроки ключей и окно повтора работают как в жизни. Раз в минуту — новая эпоха.
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import type { FromWorker, ToWorker } from "../src/page/cryptor.worker.ts";

interface Fake {
  type?: string;
  data: ArrayBuffer;
  getMetadata(): { mimeType: string };
}
const hours = Number(process.env.S2_HOURS ?? "12");
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("нужен node --expose-gc");

let clock = 0;
performance.now = () => clock;
const g = globalThis as unknown as Record<string, unknown>;
const replies: FromWorker[] = [];
g.onmessage = null;
g.self = { addEventListener: () => undefined };
g.postMessage = (m: FromWorker) => void replies.push(m);
await import("../src/page/cryptor.worker.ts");
const ready = replies.shift();
const encryptor = ready?.op === "ready" ? ready.encryptor : "";
const post = (m: ToWorker): void => (g.onmessage as (e: { data: ToWorker }) => void)({ data: m });

/** Ответ на stats приходит после всех прежних сообщений: так видно, что ключ принят. */
let asked = 0;
async function stats(): Promise<Extract<FromWorker, { op: "stats" }>> {
  post({ op: "stats", n: ++asked, reset: false });
  for (;;) {
    for (let m = replies.shift(); m; m = replies.shift()) {
      if (m.op === "stats" && m.n === asked) return m;
      if (m.op === "keyError") throw new Error(m.error);
    }
    await new Promise((r) => setImmediate(r));
  }
}

let coder = 0;
function track(dir: "send" | "recv", kind: "audio" | "video"): (f: Fake) => Promise<Fake> {
  let push!: (f: Fake) => void;
  let got: ((f: Fake) => void) | undefined;
  const readable = new ReadableStream<Fake>({ start: (c) => void (push = (f) => c.enqueue(f)) });
  const writable = new WritableStream<Fake>({ write: (f) => got?.(f) });
  post({
    op: "attach",
    coder: ++coder,
    dir,
    track: `${dir}:${kind}`,
    id: "p",
    kind,
    codec: undefined,
    observe: false,
    readable,
    writable,
  } as unknown as ToWorker);
  return (f) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${dir}:${kind}: кадр не вышел`)), 5000);
      got = (x) => {
        clearTimeout(t);
        resolve(x);
      };
      push(f);
    });
}

const payload = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7) & 0xff);
const sound = payload(120);
const delta = payload(1800);
delta[0] = 1; // младший бит VP8 — не ключевой кадр
const make = (body: Uint8Array, mimeType: string, type?: string): Fake => ({
  ...(type ? { type } : {}),
  data: body.slice().buffer as ArrayBuffer,
  getMetadata: () => ({ mimeType }),
});

post({ op: "init", timing: {}, keySize: 128, tap: 0 });
let epoch = -1;
async function nextEpoch(): Promise<void> {
  epoch++;
  const key = new Uint8Array(32);
  new DataView(key.buffer).setUint32(0, epoch + 1);
  const recv = Array.from({ length: 10 }, (_, i) => ({ id: i ? `q${i}` : "p", key: key.slice() }));
  post({ op: "epoch", epoch, removal: epoch % 2 === 1, encryptor, send: key, recv });
  await stats();
}
await nextEpoch();
const audio = [track("send", "audio"), track("recv", "audio")] as const;
const video = [track("send", "video"), track("recv", "video")] as const;

const rows: Record<string, number>[] = [];
let frames = 0;
let cpu = process.cpuUsage();
async function report(hour: number): Promise<void> {
  const used = process.cpuUsage(cpu);
  const s = await stats();
  for (let i = 0; i < 3; i++) {
    gc?.();
    await new Promise((r) => setTimeout(r, 60)); // заодно срабатывает стирание ключей по таймеру
  }
  const m = process.memoryUsage();
  const row = {
    hour,
    epochs: epoch,
    frames,
    cpuUsPerFrame: frames
      ? Math.round(((used.user + used.system) / (frames - (rows.at(-1)?.frames ?? 0))) * 10) / 10
      : 0,
    heapMb: Math.round(m.heapUsed / 1e4) / 100,
    buffersMb: Math.round(m.arrayBuffers / 1e4) / 100,
    rssMb: Math.round(m.rss / 1e6),
    ringSlots: s.slots,
    overruns: s.overruns,
    dropped: s.tracks.reduce(
      (n, t) =>
        n + t.dropNoKey + t.dropBehind + t.dropTimeout + t.dropAuth + t.dropFormat + t.dropReplay,
      0,
    ),
  };
  rows.push(row);
  console.log(JSON.stringify(row));
  cpu = process.cpuUsage();
}

const same = (a: ArrayBuffer, b: Uint8Array): boolean => Buffer.compare(Buffer.from(a), b) === 0;
const pass = async (
  [send, recv]: typeof audio,
  body: Uint8Array,
  mime: string,
  type?: string,
): Promise<void> => {
  const wire = await send(make(body, mime, type));
  if (same(wire.data, body)) throw new Error("кадр вышел открытым");
  const plain = await recv(make(new Uint8Array(wire.data), mime, type));
  if (!same(plain.data, body)) throw new Error("кадр не совпал");
  frames += 2;
};

await report(0);
let nextVideo = 0;
for (let hour = 1; hour <= hours; hour++) {
  for (const end = hour * 3_600_000; clock < end; clock += 20) {
    if (clock > 0 && clock % 60_000 === 0) await nextEpoch();
    await pass(audio, sound, "audio/opus");
    for (; nextVideo <= clock; nextVideo += 1000 / 30)
      await pass(video, delta, "video/VP8", "delta");
  }
  await report(hour);
}
mkdirSync("results", { recursive: true });
writeFileSync(
  "results/frames.json",
  `${JSON.stringify({ scenario: "frames", hours, cpu: cpus()[0]?.model, rows }, null, 1)}\n`,
);
process.exit(0);
