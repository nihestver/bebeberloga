// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Свой worker шифрования кадров (вариант Б): формат — RFC 9605 (../shared/sframe.ts), смена
// ключа — `CRYPTO.md` §5.3 (../shared/keyring.ts). Один worker = один экземпляр шифратора:
// счётчик CTR общий для всех его исходящих треков и слоёв simulcast (§5.2). Поэтому encryptor_id
// создаёт сам worker: перезапуск обнуляет счётчик и всегда даёт новый id, то есть новый ключ.
// Сомнительный кадр отбрасывается всегда: пути «пропустить как есть» в этом файле нет.

import type { CryptoStats, TapFrame } from "../shared/config.ts";
import {
  CODEC_ID,
  codecFromMime,
  escapeNal,
  layoutOf,
  openHead,
  unescapeNal,
  type Codec,
} from "../shared/framing.ts";
import { keyIndex, ReceiveRing, SendKeys, TIMING, type Timing } from "../shared/keyring.ts";
import { ReplayWindow } from "../shared/replay.ts";
import {
  concat,
  decodeHeader,
  deriveFrameKey,
  open,
  seal,
  SUITE_AES128,
  SUITE_AES256,
  type FrameKey,
} from "../shared/sframe.ts";

type Frame = RTCEncodedVideoFrame | RTCEncodedAudioFrame;
/** В lib.dom этих типов worker-а нет. */
interface RTCRtpScriptTransformer {
  readonly readable: ReadableStream<Frame>;
  readonly writable: WritableStream<Frame>;
  readonly options: unknown;
  sendKeyFrameRequest(): Promise<void>;
}
export interface AttachOptions {
  /** Номер RTCRtpSender или RTCRtpReceiver в окне. Имена треков приходят от сервера и не уникальны. */
  coder: number;
  dir: "send" | "recv";
  track: string;
  id: string; // «устройство/encryptor_id»; у отправителя — свой
  kind: "audio" | "video";
  codec: string | undefined;
  observe: boolean;
}
export type ToWorker =
  | { op: "init"; timing: Partial<Timing>; keySize: 128 | 256; tap: number }
  | ({
      op: "attach";
      readable: ReadableStream<Frame>;
      writable: WritableStream<Frame>;
    } & AttachOptions)
  | { op: "repoint"; options: AttachOptions }
  | {
      op: "epoch";
      epoch: number;
      removal: boolean;
      /** Для какого encryptor_id выведен `send`: ключ чужого запуска шифратора не принимается. */
      encryptor: string;
      send: Uint8Array<ArrayBuffer>;
      recv: { id: string; key: Uint8Array<ArrayBuffer> }[];
    }
  | { op: "key"; epoch: number; id: string; key: Uint8Array<ArrayBuffer> }
  /** Снятие паузы действует, только когда стоит ключ отправки не старше `epoch`. */
  | { op: "pause"; on: true }
  | { op: "pause"; on: false; epoch: number }
  /** Выход или удаление из звонка: ключи стираются, отправка прекращается. */
  | { op: "end" }
  | { op: "stats"; n: number; reset: boolean };
export type FromWorker =
  | {
      op: "stats";
      n: number;
      tracks: CryptoStats[];
      taps: TapFrame[];
      overruns: number;
      slots: number;
      lateMax: number;
    }
  | { op: "ready"; encryptor: string }
  | { op: "keyError"; error: string }
  | { op: "needKeyFrame"; track: string };

interface PeerFrameKey {
  frame: FrameKey;
  replay: ReplayWindow;
}

let timing: Timing = TIMING;
let suite = SUITE_AES128;
let tapLimit = 0;
let ring = new ReceiveRing<PeerFrameKey>(timing);
let sendKeys = new SendKeys<{ frame: FrameKey; index: number }>(timing);
let ctr = 0;
let paused = false;
/** Пауза снимется, когда встанет ключ отправки этой эпохи. */
let resumeAt: number | null = null;
let sendEpoch = -1;
let ended = false;
/** Ключ эпохи не удалось принять: прежним ключом больше не шифруем до следующей удачной эпохи. */
let broken = false;
let lateMax = 0;
const taps: TapFrame[] = [];
const tracks = new Map<number, Track>();
const now = (): number => performance.now();
const b64 = (b: Uint8Array): string => btoa(Array.from(b, (c) => String.fromCharCode(c)).join(""));

/** Ожидающие ключа просыпаются на каждом изменении кольца. */
let wake: (() => void)[] = [];
function changed(): void {
  const w = wake;
  wake = [];
  for (const f of w) f();
}

class Track {
  o: AttachOptions;
  queue: { frame: Frame; at: number }[] = [];
  private notify: (() => void) | undefined;
  private lost = false;
  private transformer: RTCRtpScriptTransformer | undefined;
  private us: number[] = [];
  private tapped = 0;
  /** Через этот sender или receiver прошёл хотя бы один кадр. */
  used = false;
  s = this.zero();

  constructor(o: AttachOptions, transformer?: RTCRtpScriptTransformer) {
    this.o = o;
    this.transformer = transformer;
  }

  private zero(): Omit<CryptoStats, "track" | "dir" | "codec" | "p50us" | "p99us" | "maxUs"> {
    return {
      frames: 0,
      bytes: 0,
      held: 0,
      heldMaxMs: 0,
      dropNoKey: 0,
      dropBehind: 0,
      dropTimeout: 0,
      dropAuth: 0,
      dropFormat: 0,
      dropReplay: 0,
      keyRequests: 0,
    };
  }

  stats(reset: boolean): CryptoStats {
    const sorted = this.us.slice().sort((a, b) => a - b);
    const q = (p: number): number => Math.round(sorted[Math.floor(p * (sorted.length - 1))] ?? 0);
    const out: CryptoStats = {
      track: this.o.track,
      dir: this.o.dir,
      codec: this.o.codec ?? "",
      ...this.s,
      p50us: q(0.5),
      p99us: q(0.99),
      maxUs: q(1),
    };
    if (reset) {
      this.s = this.zero();
      this.us = [];
    }
    return out;
  }

  private took(t0: number): void {
    if (this.us.length < 20000) this.us.push((now() - t0) * 1000);
  }

  async run(readable: ReadableStream<Frame>, writable: WritableStream<Frame>): Promise<void> {
    const out = writable.getWriter();
    const work = this.drain(out);
    const reader = readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.used = true;
        this.queue.push({ frame: value, at: now() });
        // предел очереди — и для удержания, и на случай, если worker не успевает
        if (this.queue.length > timing.holdFrames) {
          this.queue.shift();
          this.s.dropTimeout++;
          this.lost = true;
        }
        this.notify?.();
      }
    } catch {
      // поток закрыт вместе с треком
    }
    this.closed = true;
    this.notify?.();
    await work;
  }
  private closed = false;

  private async drain(out: WritableStreamDefaultWriter<Frame>): Promise<void> {
    for (;;) {
      const item = this.queue.shift();
      if (!item) {
        if (this.closed) return;
        await new Promise<void>((r) => (this.notify = r));
        continue;
      }
      let result: Frame | null = null;
      try {
        result =
          this.o.dir === "send"
            ? await this.encrypt(item.frame)
            : await this.decrypt(item.frame, item.at);
      } catch {
        this.s.dropFormat++;
      }
      if (!result) continue;
      this.s.frames++;
      this.s.bytes += result.data.byteLength;
      try {
        await out.write(result);
      } catch {
        return;
      }
    }
  }

  private codec(frame: Frame): Codec | null {
    const mime = (frame.getMetadata() as { mimeType?: string }).mimeType ?? this.o.codec;
    this.o.codec = mime;
    return codecFromMime(mime);
  }

  private isKey(frame: Frame): boolean {
    return "type" in frame && frame.type === "key";
  }

  private tap(frame: Frame, clear: number, plain: Uint8Array | undefined, wire: Uint8Array): void {
    if (this.tapped >= tapLimit) return;
    this.tapped++;
    taps.push({
      track: this.o.track,
      kind: this.o.kind,
      codec: this.o.codec ?? "",
      key: this.isKey(frame),
      clear,
      ...(plain ? { plain: b64(plain) } : {}),
      wire: b64(wire),
    });
  }

  private async encrypt(frame: Frame): Promise<Frame | null> {
    const t0 = now();
    const active = paused || broken || ended ? null : sendKeys.current(t0);
    if (!active) {
      this.s.dropNoKey++;
      return null;
    }
    const data = new Uint8Array(frame.data);
    if (data.length === 0) return null;
    const codec = this.codec(frame);
    const layout = codec && layoutOf(codec, this.isKey(frame), data);
    if (!codec || !layout) {
      this.s.dropFormat++;
      return null;
    }
    const head = layout.annexB
      ? openHead(codec, data.subarray(0, layout.clear))
      : data.slice(0, layout.clear);
    const { frame: key, index } = active.key;
    const aad = concat(Uint8Array.of(CODEC_ID[codec]), head);
    const sealed = await seal(key, index, ctr++, aad, data.slice(layout.clear));
    const wire = concat(head, layout.annexB ? escapeNal(head, sealed) : sealed);
    this.tap(frame, head.length, data, wire);
    frame.data = wire.buffer;
    this.took(t0);
    return frame;
  }

  private async decrypt(frame: Frame, arrived: number): Promise<Frame | null> {
    const data = new Uint8Array(frame.data);
    if (data.length === 0) return null;
    const codec = this.codec(frame);
    if (this.o.observe) {
      this.tap(frame, 0, undefined, data);
      return null;
    }
    const layout = codec && layoutOf(codec, this.isKey(frame), data);
    if (!codec || !layout) {
      this.s.dropFormat++;
      this.lost = true;
      return null;
    }
    const head = data.slice(0, layout.clear);
    const body = data.slice(layout.clear);
    const sealed = layout.annexB ? unescapeNal(head, body) : body;
    const header = sealed && decodeHeader(sealed);
    if (!sealed || !header) {
      this.s.dropFormat++;
      this.lost = true;
      return null;
    }
    let verdict = ring.lookup(header.kid, this.o.id, now());
    const deadline = arrived + timing.holdMs;
    const wasHeld = verdict.kind === "hold";
    while (verdict.kind === "hold") {
      const left = deadline - now();
      if (left <= 0) break;
      await new Promise<void>((r) => {
        const timer = setTimeout(r, left);
        wake.push(() => {
          clearTimeout(timer);
          r();
        });
      });
      verdict = ring.lookup(header.kid, this.o.id, now());
    }
    if (verdict.kind !== "key") {
      if (verdict.kind === "hold") this.s.dropTimeout++;
      else this.s.dropBehind++;
      this.lost = true;
      return null;
    }
    if (wasHeld) {
      this.s.held++;
      this.s.heldMaxMs = Math.max(this.s.heldMaxMs, Math.round(now() - arrived));
    }
    const t0 = now();
    let plain: Uint8Array<ArrayBuffer>;
    try {
      plain = await open(
        verdict.key.frame,
        header,
        concat(Uint8Array.of(CODEC_ID[codec]), head),
        sealed,
      );
    } catch {
      this.s.dropAuth++;
      this.lost = true;
      return null;
    }
    if (!verdict.key.replay.accept(header.ctr)) {
      this.s.dropReplay++;
      return null;
    }
    lateMax = Math.max(lateMax, verdict.key.replay.lateMax);
    // §5.3 п. 4: кадры терялись, ключ появился — один запрос ключевого кадра
    if (this.lost && this.o.kind === "video") {
      this.lost = false;
      if (!this.isKey(frame)) this.requestKeyFrame();
    }
    frame.data = concat(head, plain).buffer;
    this.took(t0);
    return frame;
  }

  private requestKeyFrame(): void {
    this.s.keyRequests++;
    if (this.transformer) void this.transformer.sendKeyFrameRequest().catch(() => undefined);
    else postMessage({ op: "needKeyFrame", track: this.o.track } satisfies FromWorker);
  }
}

/** Сообщение с именем трека может обогнать событие rtctransform. */
const named = new Map<number, AttachOptions>();

function attach(
  o: AttachOptions,
  readable: ReadableStream<Frame>,
  writable: WritableStream<Frame>,
  transformer?: RTCRtpScriptTransformer,
): void {
  const t = new Track(named.get(o.coder) ?? o, transformer);
  tracks.set(o.coder, t);
  void t.run(readable, writable);
}

self.addEventListener("rtctransform", (e) => {
  const t = (e as Event & { transformer: RTCRtpScriptTransformer }).transformer;
  attach(t.options as AttachOptions, t.readable, t.writable, t);
});

// Сообщения с ключами обрабатываются по порядку: вывод ключа асинхронный.
let chain: Promise<void> = Promise.resolve();
onmessage = (e: MessageEvent<ToWorker>): void => {
  const m = e.data;
  if (m.op === "attach") return attach(m, m.readable, m.writable);
  chain = chain
    .then(() => handle(m))
    .catch((error: unknown) => {
      // ошибка не рвёт очередь: следующие эпохи и пауза обрабатываются
      if (m.op === "epoch") broken = true;
      postMessage({ op: "keyError", error: String(error) } satisfies FromWorker);
    });
};

const KEY_LEN = 32;
/** Вывод ключа кадра; исходные байты стираются в любом случае. */
async function derive(raw: Uint8Array<ArrayBuffer>, index: number): Promise<FrameKey> {
  try {
    if (raw.length !== KEY_LEN) throw new Error(`ключ медиа: ${raw.length} байт`);
    return await deriveFrameKey(raw, index, suite);
  } finally {
    raw.fill(0);
  }
}

// Ключи стираются по часам, а не при следующем кадре: у молчащего участника кадров нет.
setInterval(() => {
  ring.expire(now());
  sendKeys.current(now());
}, 50);

const encryptor = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
  b.toString(16).padStart(2, "0"),
).join("");
postMessage({ op: "ready", encryptor } satisfies FromWorker);

async function handle(m: Exclude<ToWorker, { op: "attach" }>): Promise<void> {
  switch (m.op) {
    case "init":
      timing = { ...TIMING, ...m.timing };
      suite = m.keySize === 256 ? SUITE_AES256 : SUITE_AES128;
      tapLimit = m.tap;
      ring = new ReceiveRing(timing);
      sendKeys = new SendKeys(timing);
      break;
    case "repoint": {
      // стало известно, чей это трек, или transceiver переиспользован; потоки уже у worker-а
      named.set(m.options.coder, m.options);
      const t = tracks.get(m.options.coder);
      if (t) t.o = { ...m.options, codec: m.options.codec ?? t.o.codec };
      changed();
      break;
    }
    case "epoch": {
      if (ended) return;
      const at = now();
      const index = keyIndex(m.epoch, 0, timing.ring);
      // срок жизни прежних ключей приёма идёт с commit-а, даже если вывод новых не удастся
      ring.advance(m.epoch, m.removal, at);
      changed();
      if (m.encryptor !== encryptor) {
        m.send.fill(0);
        for (const r of m.recv) r.key.fill(0);
        // ключ выведен для другого запуска шифратора: счётчик CTR этого запуска с ним уже встречался
        throw new Error("ключ отправки выведен для другого encryptor_id");
      }
      const [own, ...recv] = await Promise.all([
        derive(m.send, index),
        ...m.recv.map((r) => derive(r.key, index)),
      ]);
      m.recv.forEach((r, i) =>
        ring.set(m.epoch, r.id, { frame: recv[i] as FrameKey, replay: new ReplayWindow() }),
      );
      // после сбоя прежним ключом шифровать нельзя, поэтому без задержки
      sendKeys.advance(m.epoch, { frame: own, index }, m.removal || broken, at);
      broken = false;
      sendEpoch = Math.max(sendEpoch, m.epoch);
      if (resumeAt !== null && sendEpoch >= resumeAt) {
        paused = false;
        resumeAt = null;
      }
      changed();
      break;
    }
    case "key": {
      if (ended) {
        m.key.fill(0);
        return;
      }
      const index = keyIndex(m.epoch, 0, timing.ring);
      ring.set(m.epoch, m.id, { frame: await derive(m.key, index), replay: new ReplayWindow() });
      changed();
      break;
    }
    case "pause":
      if (m.on) {
        paused = true;
        resumeAt = null;
      } else if (sendEpoch >= m.epoch) paused = false;
      else resumeAt = m.epoch;
      break;
    case "end":
      ended = true;
      ring = new ReceiveRing(timing);
      sendKeys = new SendKeys(timing);
      changed();
      break;
    case "stats":
      postMessage({
        op: "stats",
        n: m.n,
        tracks: [...tracks.values()].filter((t) => t.used).map((t) => t.stats(m.reset)),
        taps: taps.splice(0),
        overruns: ring.overruns,
        slots: ring.size(now()),
        lateMax,
      } satisfies FromWorker);
      break;
  }
}
