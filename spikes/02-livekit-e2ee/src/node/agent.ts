// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Устройство в звонке: MLS-состояние, соединение с DS и вывод ключей медиа.
// В продукте это crypto-core в main-процессе; окно получает от агента только готовые ключи
// по (устройство, класс, encryptor_id, эпоха) — `CRYPTO.md` §5.2.

import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { b64, deviceId, mls, un64, type CallDevice, type FromDs, type ToDs } from "./mls";

export interface PeerKey {
  device: string;
  encryptor: string; // hex, 8 байт
  key: string; // base64, 32 байта
}
/** Агент → окно. */
export type KeyEvent =
  | { t: "ack"; token: string }
  | { t: "epoch"; epoch: number; removal: boolean; send: string; recv: PeerKey[] }
  | { t: "key"; epoch: number; recv: PeerKey }
  | { t: "pause"; on: boolean };

export interface AgentOptions {
  /** Удержать применение чужих commit-ов: модель отставшего получателя. */
  commitDelayMs?: number;
  /** Сколько назначений коммитером пропустить: модель сбоя коммитера. */
  ignoreDesignations?: number;
  /** Добавка к пути до DS в одну сторону (локальные прогоны без сети). */
  legDelayMs?: number;
  removePauseMs?: number; // CALL_REMOVE_PAUSE
}

const TRACK_CLASS = 1;

export class CallAgent extends EventEmitter<{ key: [KeyEvent]; removed: [] }> {
  readonly name: string;
  readonly o: Required<AgentOptions>;
  private device: CallDevice;
  private ws: WebSocket | undefined;
  private group: Buffer = Buffer.alloc(0);
  private inGroup = false;
  private own = "";
  private watched = new Map<string, Set<string>>();
  private proposals = new Map<number, { epoch: number; kind: string }>();
  private hasPending = false;
  /** Опубликованные, но ещё не применённые Remove: устройство → отсчёт до паузы. */
  private removes = new Map<string, NodeJS.Timeout>();
  private overdue = new Set<string>();
  private paused = false;
  private inbox: Promise<void> = Promise.resolve();
  rttMs = 0;
  /** Моменты применения эпох (мс Unix) — разброс между участниками. */
  readonly merges: { epoch: number; at: number; own: boolean; removal: boolean }[] = [];
  pauses = 0;

  constructor(name: string, o: AgentOptions = {}) {
    super();
    this.name = name;
    this.o = { commitDelayMs: 0, ignoreDesignations: 0, legDelayMs: 0, removePauseMs: 2000, ...o };
    this.device = new mls.CallDevice(name);
  }

  async connect(url: string): Promise<void> {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    this.ws = ws;
    await new Promise<void>((done, fail) => {
      ws.once("open", done);
      ws.once("error", fail);
    });
    ws.on("error", () => ws.terminate());
    const samples: number[] = [];
    for (let n = 0; n < 5; n++) {
      const t0 = performance.now();
      const pong = new Promise<void>((done) => ws.once("message", () => done()));
      await this.leg();
      ws.send(JSON.stringify({ t: "ping", n } satisfies ToDs));
      await pong;
      await this.leg();
      samples.push(performance.now() - t0);
    }
    this.rttMs = samples.sort((a, b) => a - b)[2] ?? 0;
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as FromDs;
      const due =
        performance.now() + this.o.legDelayMs + (m.t === "commit" ? this.o.commitDelayMs : 0);
      // порядок сообщений DS сохраняется: задержанный commit задерживает и следующие за ним
      this.inbox = this.inbox.then(async () => {
        const wait = due - performance.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        this.handle(m);
      });
    });
  }

  private leg(): Promise<void> {
    const ms = this.o.legDelayMs;
    return ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  private send(m: ToDs): void {
    const ws = this.ws;
    if (!ws) return;
    const go = (): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
    };
    if (this.o.legDelayMs) setTimeout(go, this.o.legDelayMs);
    else go();
  }

  join(room: string, encryptor: string): void {
    this.own = encryptor;
    this.send({
      t: "join",
      device: this.name,
      room,
      keyPackage: b64(this.device.keyPackage()),
      rttMs: this.rttMs,
    });
  }

  leave(): void {
    this.dropTimers();
    this.send({ t: "leave" });
    this.inGroup = false;
  }

  close(): void {
    this.dropTimers();
    this.ws?.close();
  }

  /** Окно увидело трек с новым encryptor_id. */
  watch(device: string, encryptor: string): void {
    if (!/^[0-9a-f]{16}$/.test(encryptor)) return; // метаданные трека приходят от SFU
    const set = this.watched.get(device) ?? new Set<string>();
    // новый запуск шифратора вытесняет самый старый: ложные id от сервера не глушат честный
    set.delete(encryptor);
    for (const old of set) if (set.size >= 8) set.delete(old);
    set.add(encryptor);
    this.watched.set(device, set);
    if (!this.inGroup || !this.device.members(this.group).includes(device)) return;
    this.emit("key", {
      t: "key",
      epoch: this.device.epoch(this.group),
      recv: this.peerKey(device, encryptor),
    });
  }

  private peerKey(device: string, encryptor: string): PeerKey {
    return { device, encryptor, key: b64(this.mediaKey(device, encryptor)) };
  }

  private mediaKey(device: string, encryptor: string): Buffer {
    return this.device.mediaKey(
      this.group,
      deviceId(device),
      TRACK_CLASS,
      Buffer.from(encryptor, "hex"),
    );
  }

  private leaves(): Record<string, number> {
    return Object.fromEntries(
      this.device.members(this.group).map((m) => [m, this.device.leafIndex(this.group, m)]),
    );
  }

  /** Удалил ли commit кого-то — по самой группе MLS, а не по слову DS. */
  private removed(before: string[]): boolean {
    const now = new Set(this.device.members(this.group));
    return before.some((m) => !now.has(m));
  }

  private dropTimers(): void {
    for (const t of this.removes.values()) clearTimeout(t);
    this.removes.clear();
    this.overdue.clear();
  }

  private entered(epoch: number, removal: boolean, own: boolean): void {
    this.inGroup = true;
    this.hasPending = false;
    for (const [id, p] of this.proposals) if (p.epoch < epoch) this.proposals.delete(id);
    const members = new Set(this.device.members(this.group));
    // пауза снимается, только когда применены все просроченные Remove, а не любой из них
    for (const [device, timer] of this.removes)
      if (!members.has(device)) {
        clearTimeout(timer);
        this.removes.delete(device);
        this.overdue.delete(device);
      }
    if (this.paused && this.overdue.size === 0) {
      this.paused = false;
      this.emit("key", { t: "pause", on: false });
    }
    const recv: PeerKey[] = [];
    for (const [device, set] of this.watched)
      if (members.has(device)) for (const e of set) recv.push(this.peerKey(device, e));
    this.merges.push({ epoch, at: performance.timeOrigin + performance.now(), own, removal });
    this.emit("key", {
      t: "epoch",
      epoch,
      removal,
      send: b64(this.mediaKey(this.name, this.own)),
      recv,
    });
  }

  private handle(m: FromDs): void {
    switch (m.t) {
      case "joinAck":
        this.group = un64(m.groupId);
        this.emit("key", { t: "ack", token: m.token });
        if (m.create) {
          this.device.createGroup(this.group, un64(m.externalSender));
          this.send({ t: "created", leaves: this.leaves() });
          this.entered(0, false, true);
        }
        break;
      case "proposal":
        // §5.3 п. 7: свой отсчёт у каждого Remove, от первой публикации и при любой эпохе:
        // клиент, застрявший на старой эпохе, обязан остановить отправку
        if (m.kind === "remove" && this.inGroup && !this.removes.has(m.device))
          this.removes.set(
            m.device,
            setTimeout(() => {
              this.overdue.add(m.device);
              if (this.paused) return;
              this.paused = true;
              this.pauses++;
              this.emit("key", { t: "pause", on: true });
            }, this.o.removePauseMs),
          );
        if (!this.inGroup || m.epoch !== this.device.epoch(this.group)) break;
        this.device.receive(un64(m.msg));
        this.proposals.set(m.id, { epoch: m.epoch, kind: m.kind });
        break;
      case "designate": {
        if (!this.inGroup || m.epoch !== this.device.epoch(this.group) || this.hasPending) break;
        if (this.o.ignoreDesignations > 0) {
          this.o.ignoreDesignations--;
          break;
        }
        const out = this.device.commitPending(this.group);
        this.hasPending = true;
        this.send({
          t: "commit",
          epoch: m.epoch,
          commit: b64(out.commit),
          ...(out.welcome ? { welcome: b64(out.welcome) } : {}),
          ids: [...this.proposals].filter(([, p]) => p.epoch === m.epoch).map(([id]) => id),
        });
        break;
      }
      case "accepted": {
        const before = this.device.members(this.group);
        const epoch = this.device.mergePending(this.group);
        this.entered(epoch, this.removed(before), true);
        this.send({ t: "leaves", epoch, leaves: this.leaves() });
        break;
      }
      case "rejected":
        if (this.hasPending && this.device.epoch(this.group) === m.epoch) {
          this.device.clearPending(this.group);
          this.hasPending = false;
        }
        break;
      case "commit": {
        if (!this.inGroup || m.epoch !== this.device.epoch(this.group) + 1) break;
        if (this.hasPending) this.device.clearPending(this.group);
        const before = this.device.members(this.group);
        const epoch = this.device.receive(un64(m.msg));
        if (epoch !== null) this.entered(epoch, this.removed(before), false);
        break;
      }
      case "welcome":
        this.entered(this.device.join(un64(m.msg)), false, false);
        break;
      case "removed":
        this.inGroup = false;
        this.dropTimers();
        this.emit("removed");
        break;
      case "pong":
        break;
    }
  }
}
