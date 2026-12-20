// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Две реализации E2EE за одним интерфейсом. Обе получают одни и те же ключи от агента.
//   LkE2ee  — штатный E2EEManager livekit-client и KeyProvider «ключ на участника».
//   OwnE2ee — свой менеджер (точка подключения `encryption.e2eeManager`) и cryptor.worker.ts.

import {
  BaseKeyProvider,
  ParticipantEvent,
  RoomEvent,
  type BaseE2EEManager,
  type Room,
  type RoomOptions,
  type Track,
} from "livekit-client";
import LkWorker from "livekit-client/e2ee-worker?worker";
import type { KeyEvent } from "../node/agent";
import type { CryptoStats, PeerConfig, TapFrame } from "../shared/config.ts";
import { keyIndex, TIMING } from "../shared/keyring.ts";
import type { AttachOptions, FromWorker, ToWorker } from "./cryptor.worker.ts";
import OwnWorker from "./cryptor.worker.ts?worker";

export interface WorkerReport {
  tracks: CryptoStats[];
  taps: TapFrame[];
  overruns: number;
  slots: number;
  /** Наибольшее опоздание принятого кадра в номерах CTR. */
  lateMax: number;
}
export interface E2ee {
  options: Pick<RoomOptions, "encryption">;
  /** Преобразование не встало: окно обязано закрыть соединение (ADR-0035 п. 3). */
  onFatal?: (reason: string) => void;
  onKeys(e: KeyEvent): void;
  report(reset: boolean): Promise<WorkerReport>;
  dispose(): void;
}

const bytes = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// --- вариант А ---

class MlsKeyProvider extends BaseKeyProvider {
  constructor(keySize: 128 | 256) {
    super({
      sharedKey: false,
      ratchetWindowSize: 0,
      failureTolerance: -1,
      keyringSize: TIMING.ring,
      keySize,
    });
  }
  async set(identity: string, index: number, raw: Uint8Array<ArrayBuffer>): Promise<void> {
    const key = await crypto.subtle.importKey("raw", raw, "HKDF", false, [
      "deriveBits",
      "deriveKey",
    ]);
    this.onSetEncryptionKey(key, identity, index);
  }
}

export class LkE2ee implements E2ee {
  options: E2ee["options"];
  private keys: MlsKeyProvider;
  private worker = new LkWorker();
  private self: string;
  private switchMs: number;
  private sendEpoch = -1;

  constructor(self: string, cfg: PeerConfig) {
    this.self = self;
    this.switchMs = cfg.timing?.switchMs ?? TIMING.switchMs;
    this.keys = new MlsKeyProvider(cfg.keySize);
    this.options = { encryption: { keyProvider: this.keys, worker: this.worker } };
  }

  onKeys(e: KeyEvent): void {
    if (e.t === "end") return this.dispose();
    if (e.t === "key")
      void this.keys.set(e.recv.device, keyIndex(e.epoch, 0, TIMING.ring), bytes(e.recv.key));
    if (e.t !== "epoch") return;
    const index = keyIndex(e.epoch, 0, TIMING.ring);
    for (const r of e.recv) void this.keys.set(r.device, index, bytes(r.key));
    // у KeyProvider установка своего ключа сразу переключает отправку, поэтому задержка — здесь
    const go = (): void => {
      if (e.epoch <= this.sendEpoch) return;
      this.sendEpoch = e.epoch;
      void this.keys.set(this.self, index, bytes(e.send));
    };
    if (e.removal || this.sendEpoch < 0) go();
    else setTimeout(go, this.switchMs);
  }

  report(): Promise<WorkerReport> {
    return Promise.resolve({ tracks: [], taps: [], overruns: 0, slots: 0, lateMax: 0 });
  }
  dispose(): void {
    this.worker.terminate();
  }
}

// --- вариант Б ---

const CODER = Symbol("s2");
type Streams = { readable: ReadableStream; writable: WritableStream };
type Coder = (RTCRtpSender | RTCRtpReceiver) & {
  [CODER]?: number;
  createEncodedStreams?: () => Streams;
};

/** Имя трека несёт encryptor_id; формат метаданных в продукте определит B7 (`MEDIA.md`). */
export const trackName = (kind: string, encryptor: string): string => `${kind}.${encryptor}`;
export const encryptorOf = (name: string): string | null =>
  /^[a-z]+\.([0-9a-f]{16})$/.exec(name)?.[1] ?? null;

type Listener = (...args: never[]) => void;

export class OwnE2ee implements E2ee, BaseE2EEManager {
  options: E2ee["options"];
  isEnabled = true;
  isDataChannelEncryptionEnabled = false;
  private worker = new OwnWorker();
  private cfg: PeerConfig;
  private self: string;
  private coders = 0;
  private transforms = 0;
  private n = 0;
  private waiting = new Map<number, (r: WorkerReport) => void>();
  private listeners = new Map<string, Listener[]>();
  /** encryptor_id создаёт worker вместе со своим счётчиком; окно только публикует его. */
  readonly encryptor: Promise<string>;
  readonly errors: string[] = [];
  onFatal?: (reason: string) => void;

  constructor(self: string, cfg: PeerConfig) {
    this.cfg = cfg;
    this.self = self;
    let ready: (id: string) => void;
    this.encryptor = new Promise((done) => (ready = done));
    this.options = { encryption: { e2eeManager: this } };
    this.worker.onmessage = (e: MessageEvent<FromWorker>): void => {
      const m = e.data;
      if (m.op === "stats") {
        this.waiting.get(m.n)?.(m);
        this.waiting.delete(m.n);
      } else if (m.op === "ready") ready(m.encryptor);
      else if (m.op === "keyError") this.errors.push(m.error);
      // op needKeyFrame: createEncodedStreams не даёт запросить ключевой кадр; это делает сам
      // приёмник WebRTC, когда видит разрыв. Число запросов — в статистике worker-а.
    };
    this.post({ op: "init", timing: cfg.timing ?? {}, keySize: cfg.keySize, tap: cfg.tap });
  }

  private post(m: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(m, transfer);
  }

  onKeys(e: KeyEvent): void {
    const id = (r: { device: string; encryptor: string }): string => `${r.device}/${r.encryptor}`;
    // ключи передаются с владением: копии в окне не остаётся
    if (e.t === "epoch") {
      const send = bytes(e.send);
      const recv = e.recv.map((r) => ({ id: id(r), key: bytes(r.key) }));
      const m = {
        op: "epoch",
        epoch: e.epoch,
        removal: e.removal,
        encryptor: e.encryptor,
      } as const;
      this.post({ ...m, send, recv }, [send.buffer, ...recv.map((r) => r.key.buffer)]);
    } else if (e.t === "key") {
      const key = bytes(e.recv.key);
      this.post({ op: "key", epoch: e.epoch, id: id(e.recv), key }, [key.buffer]);
    } else if (e.t === "pause") this.post(e.on ? { op: "pause", on: true } : { ...e, op: "pause" });
    else if (e.t === "end") this.post({ op: "end" });
  }

  report(reset: boolean): Promise<WorkerReport> {
    const n = ++this.n;
    return new Promise((done) => {
      this.waiting.set(n, done);
      this.post({ op: "stats", n, reset });
    });
  }
  dispose(): void {
    this.worker.terminate();
  }

  /**
   * Преобразование ставится сразу при создании transceiver-а, до переговоров и до событий
   * livekit-client. Отправитель, о котором библиотека не сообщает (запасной кодек), тоже закрыт;
   * приёмник, чей трек ещё не назван, удерживает кадры и ничего не воспроизводит.
   */
  cover(t: RTCRtpTransceiver): void {
    if (!this.cfg.guard) return;
    try {
      this.attach(t.sender, "send");
      this.attach(t.receiver, "recv");
    } catch (e) {
      // трек без преобразования не должен остаться в соединении ни на одни переговоры
      void t.sender.replaceTrack(null).catch(() => undefined);
      t.stop();
      this.fatal(e);
    }
  }

  private fatal(e: unknown): void {
    const reason = `преобразование не встало: ${e instanceof Error ? e.message : String(e)}`;
    this.errors.push(reason);
    this.onFatal?.(reason);
  }

  private attach(coder: Coder, dir: "send" | "recv", known?: Partial<AttachOptions>): void {
    const kind =
      (dir === "recv" ? (coder as RTCRtpReceiver).track.kind : coder.track?.kind) === "video"
        ? "video"
        : "audio";
    const before = coder[CODER];
    const n = before ?? ++this.coders;
    const options: AttachOptions = {
      coder: n,
      dir,
      track: `${dir}:?:${n}`,
      id: dir === "send" ? this.self : "?",
      kind,
      codec: undefined,
      observe: dir === "recv" && this.cfg.observe,
      ...known,
    };
    if (before !== undefined) {
      if (known) this.post({ op: "repoint", options });
      return;
    }
    if (++this.transforms === this.cfg.breakTransform)
      throw new DOMException("проверка failsafe", "InvalidStateError");
    if (this.cfg.transform === "script") {
      (coder as RTCRtpReceiver).transform = new RTCRtpScriptTransform(this.worker, options);
    } else {
      const s = coder.createEncodedStreams?.();
      if (!s) throw new Error("нет encoded transforms");
      this.post({ op: "attach", ...options, ...s }, [s.readable, s.writable]);
    }
    // метка — только после успеха: иначе повторная попытка решит, что трек уже закрыт
    coder[CODER] = n;
  }

  /** Вызов из событий livekit-client: сбой здесь тоже закрывает соединение. */
  private guarded(coder: Coder, dir: "send" | "recv", known: Partial<AttachOptions>): void {
    try {
      this.attach(coder, dir, known);
    } catch (e) {
      this.fatal(e);
    }
  }

  // --- BaseE2EEManager ---

  setup(room: Room): void {
    room.localParticipant.on(
      ParticipantEvent.LocalSenderCreated,
      (sender: RTCRtpSender, track: Track) =>
        this.guarded(sender, "send", {
          track: `send:${track.mediaStreamID}`,
          kind: track.kind === "video" ? "video" : "audio",
        }),
    );
    room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      if (!track.receiver) return;
      // объявленный сервером вид шифрования не важен: расшифровка обязательна для любого трека
      this.guarded(track.receiver, "recv", {
        track: `recv:${participant.identity}:${pub.trackName}`,
        id: `${participant.identity}/${encryptorOf(pub.trackName) ?? "?"}`,
        codec: pub.mimeType,
      });
    });
  }
  setupEngine(): void {}
  setParticipantCryptorEnabled(): void {}
  /** Кадры, вставленные сервером, не принимаются. */
  setSifTrailer(): void {}
  encryptData(): Promise<never> {
    return Promise.reject(new Error("канал данных в звонке не используется"));
  }
  handleEncryptedData(): Promise<never> {
    return Promise.reject(new Error("канал данных в звонке не используется"));
  }
  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
}
