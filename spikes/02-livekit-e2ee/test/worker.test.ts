// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Worker шифрования целиком, без WebRTC: кадры подаются через обычные потоки.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { FromWorker, ToWorker } from "../src/page/cryptor.worker.ts";

interface Fake {
  type?: string;
  data: ArrayBuffer;
  getMetadata(): { mimeType: string };
}
interface Instance {
  encryptor: string;
  errors: string[];
  post(m: unknown): void;
  stats(): Promise<Extract<FromWorker, { op: "stats" }>>;
  track(dir: "send" | "recv", id: string): { push(f: Fake): void; out: Fake[]; coder: number };
}

const g = globalThis as unknown as Record<string, unknown>;
const timers: NodeJS.Timeout[] = [];
after(() => timers.forEach((t) => clearInterval(t)));
let copies = 0;

/** Каждый импорт с новым адресом — новый worker со своим состоянием. */
async function start(): Promise<Instance> {
  const got: FromWorker[] = [];
  const native = globalThis.setInterval;
  g.onmessage = null;
  g.self = { addEventListener: () => undefined };
  g.postMessage = (m: FromWorker) => void got.push(m);
  g.setInterval = (f: () => void, ms: number) => {
    const t = native(f, ms);
    timers.push(t);
    return t;
  };
  await import(`../src/page/cryptor.worker.ts?copy=${++copies}`);
  g.setInterval = native;
  const onmessage = g.onmessage as (e: { data: ToWorker }) => void;
  // postMessage — глобальная, поэтому ответы разных копий разделяются по времени: тесты их ждут
  const mine = got;
  const ready = got.find((m) => m.op === "ready");
  const own = ready?.op === "ready" ? ready.encryptor : "";
  const post = (m: unknown): void => {
    g.postMessage = (x: FromWorker) => void mine.push(x);
    const e = m as { op: string; encryptor?: string };
    // ключ отправки выводится для своего encryptor_id, если тест не сказал иначе
    onmessage({ data: (e.op === "epoch" ? { encryptor: own, ...e } : e) as ToWorker });
  };
  let n = 0;
  let coder = 0;
  post({ op: "init", timing: {}, keySize: 128, tap: 0 });
  return {
    encryptor: ready?.op === "ready" ? ready.encryptor : "",
    get errors() {
      return mine.flatMap((m) => (m.op === "keyError" ? [m.error] : []));
    },
    post,
    async stats() {
      const id = ++n;
      post({ op: "stats", n: id, reset: false });
      for (;;) {
        const s = mine.find((m) => m.op === "stats" && m.n === id);
        if (s?.op === "stats") return s;
        await new Promise((r) => setTimeout(r, 2));
      }
    },
    track(dir, id) {
      const out: Fake[] = [];
      let push!: (f: Fake) => void;
      const readable = new ReadableStream<Fake>({
        start: (c) => void (push = (f) => c.enqueue(f)),
      });
      const writable = new WritableStream<Fake>({ write: (f) => void out.push(f) });
      const options = { coder: ++coder, dir, track: `${dir}:${coder}`, id, kind: "audio" };
      post({ op: "attach", ...options, codec: undefined, observe: false, readable, writable });
      return { push, out, coder };
    },
  };
}

const key = (b: number): Uint8Array => new Uint8Array(32).fill(b);
const frame = (text: string, mimeType = "audio/opus"): Fake => ({
  data: new TextEncoder().encode(text).buffer as ArrayBuffer,
  getMetadata: () => ({ mimeType }),
});
const copy = (f: Fake, mimeType = "audio/opus"): Fake => ({
  data: f.data.slice(0),
  getMetadata: () => ({ mimeType }),
});
const text = (f: Fake | undefined): string => new TextDecoder().decode(f?.data);
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const epoch = (n: number, b: number, id: string, removal = false): unknown => ({
  op: "epoch",
  epoch: n,
  removal,
  send: key(b),
  recv: [{ id, key: key(b) }],
});

test("без ключа кадр не уходит; с ключом расшифровывается; повтор отброшен и в другом треке", async () => {
  const w = await start();
  const a = w.track("send", "me");
  a.push(frame("рано"));
  await settle();
  assert.equal(a.out.length, 0);
  w.post(epoch(0, 1, "p"));
  await w.stats();
  a.push(frame("привет"));
  await settle();
  const [wire] = a.out;
  assert.ok(wire);
  assert.ok(!text(wire).includes("привет"));
  const r1 = w.track("recv", "p");
  const r2 = w.track("recv", "p");
  const saved = copy(wire);
  const other = copy(wire);
  r1.push(copy(wire));
  await settle();
  assert.equal(text(r1.out[0]), "привет");
  r1.push(saved);
  r2.push(other);
  await settle();
  assert.equal(r1.out.length, 1);
  assert.equal(r2.out.length, 0);
  assert.equal(
    (await w.stats()).tracks.reduce((n, t) => n + t.dropReplay, 0),
    2,
  );
});

test("открытый кадр и кадр, выданный за другой кодек, не воспроизводятся", async () => {
  const w = await start();
  w.post(epoch(0, 1, "p"));
  const a = w.track("send", "me");
  await w.stats();
  a.push(frame("opus"));
  await settle();
  const r = w.track("recv", "p");
  r.push(copy(a.out[0] as Fake, "audio/red"));
  r.push(frame("\u0000открытый звук от сервера"));
  await settle();
  assert.equal(r.out.length, 0);
  assert.equal((await w.stats()).tracks.find((t) => t.dir === "recv")?.dropAuth, 2);
});

test("кадр до имени трека удерживается и расшифровывается после", async () => {
  const w = await start();
  w.post(epoch(0, 1, "p"));
  const a = w.track("send", "me");
  await w.stats();
  a.push(frame("первый"));
  await settle();
  const r = w.track("recv", "?");
  r.push(copy(a.out[0] as Fake));
  await settle();
  assert.equal(r.out.length, 0);
  w.post({
    op: "repoint",
    options: {
      coder: r.coder,
      dir: "recv",
      track: "recv:p",
      id: "p",
      kind: "audio",
      observe: false,
    },
  });
  await settle();
  assert.equal(text(r.out[0]), "первый");
});

test("сбой ключа эпохи останавливает отправку; следующая эпоха и пауза работают", async () => {
  const w = await start();
  w.post(epoch(0, 1, "p"));
  const a = w.track("send", "me");
  await w.stats();
  a.push(frame("1"));
  await settle();
  assert.equal(a.out.length, 1);
  w.post({ op: "epoch", epoch: 1, removal: true, send: new Uint8Array(5), recv: [] });
  await w.stats();
  a.push(frame("2"));
  await settle();
  assert.equal(a.out.length, 1);
  assert.equal(w.errors.length, 1);
  w.post(epoch(2, 3, "p"));
  await w.stats();
  a.push(frame("3"));
  await settle();
  assert.equal(a.out.length, 2);
  w.post({ op: "pause", on: true });
  await w.stats();
  a.push(frame("4"));
  await settle();
  assert.equal(a.out.length, 2);
});

test("исходные байты ключей стираются, прежние ключи уходят без кадров", async () => {
  const w = await start();
  const m = epoch(0, 1, "p") as { send: Uint8Array; recv: { key: Uint8Array }[] };
  w.post(m);
  await w.stats();
  assert.ok(m.send.every((b) => b === 0));
  assert.ok(m.recv[0]?.key.every((b) => b === 0));
  w.post(epoch(1, 2, "p", true));
  assert.equal((await w.stats()).slots, 2);
  await new Promise((r) => setTimeout(r, 620));
  assert.equal((await w.stats()).slots, 1);
});

test("ключ отправки для чужого encryptor_id не принимается, отправка стоит", async () => {
  const w = await start();
  const a = w.track("send", "me");
  w.post({ ...(epoch(0, 1, "p") as object), encryptor: "00".repeat(8) });
  await w.stats();
  a.push(frame("1"));
  await settle();
  assert.equal(a.out.length, 0);
  assert.match(w.errors[0] ?? "", /encryptor_id/);
});

test("пауза снимается только с ключом новой эпохи; конец звонка стирает ключи", async () => {
  const w = await start();
  w.post(epoch(0, 1, "p"));
  const a = w.track("send", "me");
  w.post({ op: "pause", on: true });
  w.post({ op: "pause", on: false, epoch: 1 });
  await w.stats();
  a.push(frame("1"));
  await settle();
  assert.equal(a.out.length, 0);
  w.post(epoch(1, 2, "p", true));
  await w.stats();
  a.push(frame("2"));
  await settle();
  assert.equal(a.out.length, 1);
  w.post({ op: "end" });
  assert.equal((await w.stats()).slots, 0);
  a.push(frame("3"));
  await settle();
  assert.equal(a.out.length, 1);
});

test("сбой вывода ключа: прежние ключи приёма всё равно уходят по сроку", async () => {
  const w = await start();
  w.post(epoch(0, 1, "p"));
  w.post({ op: "epoch", epoch: 1, removal: true, send: new Uint8Array(5), recv: [] });
  assert.equal((await w.stats()).slots, 2);
  await new Promise((r) => setTimeout(r, 620));
  assert.equal((await w.stats()).slots, 1);
});

test("перезапуск worker-а всегда даёт новый encryptor_id", async () => {
  const [a, b] = [await start(), await start()];
  assert.match(a.encryptor, /^[0-9a-f]{16}$/);
  assert.notEqual(a.encryptor, b.encryptor);
});
