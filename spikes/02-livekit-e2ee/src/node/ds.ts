// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Заглушка Delivery Service для группы звонка: правила `CRYPTO.md` §5.1.
// Публикует Add и Remove от имени external sender, назначает коммитера, принимает один commit
// на эпоху. Ключей и открытого текста не имеет. Через тот же порт проксирует сигналинг LiveKit:
// на тест-сервере стенду агента открыт один TCP-порт для HTTP.

import { createHmac } from "node:crypto";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { b64, mls, un64, type FromDs, type ToDs } from "./mls";

export interface DsOptions {
  port: number;
  bind: string;
  sfuPort: number;
  apiKey: string;
  apiSecret: string;
  /** Ключ доступа к стенду на сервере: без него чужой не получит токен комнаты. */
  accessKey?: string;
  commitMinIntervalMs?: number; // CALL_COMMIT_MIN_INTERVAL
  designationTimeoutMs?: number; // COMMIT_DESIGNATION_TIMEOUT_CALL
}

interface Member {
  ws: WebSocket;
  device: string;
  rttMs: number;
  joinedAt: number;
}
interface Pending {
  id: number;
  kind: "add" | "remove";
  device: string;
  keyPackage?: Buffer;
  publishedIn: number; // эпоха последней публикации; -1 — ещё нет
}
export interface CommitLog {
  at: number;
  epoch: number;
  removal: boolean;
  adds: number;
  removes: number;
  by: string;
}

const MAX_BATCH = 100;

class CallGroup {
  readonly id = Buffer.from(`call-${Math.random().toString(36).slice(2, 10)}`);
  epoch = 0;
  ready = false;
  members = new Map<string, Member>();
  waiting = new Map<string, Member>(); // Add опубликован, Welcome ещё не выдан
  pending: Pending[] = [];
  leaves: Record<string, number> = {};
  designated = new Set<string>();
  tried = new Set<string>();
  lastCommitAt = -Infinity;
  timer: NodeJS.Timeout | undefined;
}

export class DeliveryService {
  private readonly o: Required<DsOptions>;
  private readonly path: string;
  private readonly signer = new mls.DeliverySigner("s2-ds");
  private readonly rooms = new Map<string, CallGroup>();
  private nextId = 1;
  private http: Server | undefined;
  readonly log: CommitLog[] = [];

  constructor(o: DsOptions) {
    this.o = { commitMinIntervalMs: 250, designationTimeoutMs: 1000, accessKey: "", ...o };
    this.path = this.o.accessKey ? `/ds/${this.o.accessKey}` : "/ds";
  }

  async start(): Promise<void> {
    const http = createServer((req, res) => {
      if (!req.url?.startsWith("/rtc")) return void res.writeHead(404).end();
      const up = request(
        {
          host: "127.0.0.1",
          port: this.o.sfuPort,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        },
      );
      up.on("error", () => res.writeHead(502).end());
      req.pipe(up);
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
    http.on("upgrade", (req: IncomingMessage, socket, head) => {
      socket.on("error", () => socket.destroy());
      if (req.url?.startsWith("/rtc")) {
        const up = connect(this.o.sfuPort, "127.0.0.1", () => {
          const headers = req.rawHeaders.reduce((s, v, i) => s + v + (i % 2 ? "\r\n" : ": "), "");
          up.setNoDelay(true);
          up.write(`GET ${req.url} HTTP/1.1\r\n${headers}\r\n`);
          if (head.length) up.write(head);
          socket.pipe(up).pipe(socket);
        });
        up.on("error", () => socket.destroy());
        socket.on("close", () => up.destroy());
        return;
      }
      if (req.url !== this.path) return void socket.destroy();
      wss.handleUpgrade(req, socket, head, (ws) => this.serve(ws));
    });
    this.http = http;
    await new Promise<void>((done, fail) => {
      http.once("error", fail);
      http.listen(this.o.port, this.o.bind, done);
    });
  }

  stop(): void {
    this.http?.closeAllConnections();
    this.http?.close();
    for (const g of this.rooms.values()) clearTimeout(g.timer);
  }

  private token(room: string, identity: string): string {
    const now = Math.floor(Date.now() / 1000);
    const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
    const body = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({
      iss: this.o.apiKey,
      sub: identity,
      nbf: now - 60,
      exp: now + 3600,
      // каналы данных LiveKit в звонке не используются: часть служебных типов библиотека шлёт открыто
      video: { roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: false },
    })}`;
    return `${body}.${createHmac("sha256", this.o.apiSecret).update(body).digest("base64url")}`;
  }

  private send(ws: WebSocket, m: FromDs): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  }

  private serve(ws: WebSocket): void {
    let room: CallGroup | undefined;
    let roomName = "";
    let device = "";
    ws.on("error", () => ws.terminate());
    ws.on("message", (raw) => {
      let m: ToDs;
      try {
        m = JSON.parse(String(raw)) as ToDs;
      } catch {
        return ws.terminate();
      }
      if (m.t === "ping") return this.send(ws, { t: "pong", n: m.n });
      if (m.t === "join") {
        device = m.device;
        roomName = m.room;
        room = this.join(ws, m);
        return;
      }
      if (!room) return;
      if (m.t === "created") {
        room.ready = true;
        room.leaves = m.leaves;
        this.publish(room);
      } else if (m.t === "leaves") {
        if (m.epoch !== room.epoch) return;
        room.leaves = m.leaves;
        this.publish(room); // Remove, которым не хватало индекса листа
      } else if (m.t === "commit") this.commit(room, device, m);
      else if (m.t === "leave") this.leave(roomName, room, device);
    });
    ws.on("close", () => {
      if (room) this.leave(roomName, room, device);
    });
  }

  private join(ws: WebSocket, m: Extract<ToDs, { t: "join" }>): CallGroup {
    let g = this.rooms.get(m.room);
    const create = !g;
    if (!g) {
      g = new CallGroup();
      this.rooms.set(m.room, g);
    }
    const member: Member = { ws, device: m.device, rttMs: m.rttMs, joinedAt: Date.now() };
    this.send(ws, {
      t: "joinAck",
      token: this.token(m.room, m.device),
      groupId: b64(g.id),
      create,
      externalSender: b64(this.signer.publicInfo()),
    });
    if (create) g.members.set(m.device, member);
    else {
      g.waiting.set(m.device, member);
      g.pending.push({
        id: this.nextId++,
        kind: "add",
        device: m.device,
        keyPackage: un64(m.keyPackage),
        publishedIn: -1,
      });
      this.publish(g);
    }
    return g;
  }

  private leave(roomName: string, g: CallGroup, device: string): void {
    if (g.waiting.delete(device)) {
      g.pending = g.pending.filter((p) => !(p.kind === "add" && p.device === device));
      return;
    }
    if (!g.members.has(device) || g.pending.some((p) => p.kind === "remove" && p.device === device))
      return;
    if (g.members.size === 1) {
      clearTimeout(g.timer);
      this.rooms.delete(roomName);
      return;
    }
    g.pending.push({ id: this.nextId++, kind: "remove", device, publishedIn: -1 });
    this.publish(g);
  }

  /** Предложения действуют в одной эпохе, поэтому непринятые публикуются заново в каждой. */
  private publish(g: CallGroup): void {
    if (!g.ready) return;
    for (const p of g.pending.slice(0, MAX_BATCH)) {
      if (p.publishedIn === g.epoch) continue;
      let msg: Buffer;
      if (p.kind === "add") msg = this.signer.proposeAdd(g.id, g.epoch, p.keyPackage as Buffer);
      else {
        const leaf = g.leaves[p.device];
        if (leaf === undefined) continue;
        msg = this.signer.proposeRemove(g.id, g.epoch, leaf);
      }
      p.publishedIn = g.epoch;
      const out: FromDs = {
        t: "proposal",
        id: p.id,
        epoch: g.epoch,
        kind: p.kind,
        device: p.device,
        msg: b64(msg),
      };
      for (const m of g.members.values()) this.send(m.ws, out);
    }
    this.schedule(g);
  }

  private schedule(g: CallGroup): void {
    const live = g.pending.filter((p) => p.publishedIn === g.epoch);
    if (!live.length) return;
    const removal = live.some((p) => p.kind === "remove");
    // Add ждёт окна commit-а, Remove — нет; назначенного раньше коммитера Remove не ждёт
    if (g.designated.size && !removal) return;
    clearTimeout(g.timer);
    const wait = removal ? 0 : g.lastCommitAt + this.o.commitMinIntervalMs - Date.now();
    if (wait > 0) g.timer = setTimeout(() => this.designate(g, removal), wait);
    else this.designate(g, removal);
  }

  private designate(g: CallGroup, removal: boolean): void {
    const leaving = new Set(g.pending.filter((p) => p.kind === "remove").map((p) => p.device));
    const order = [...g.members.values()]
      .filter((m) => !leaving.has(m.device) && !g.tried.has(m.device))
      .sort((a, b) => a.rttMs - b.rttMs || a.joinedAt - b.joinedAt);
    if (!order.length) {
      if (!g.tried.size) return;
      g.tried.clear();
      return this.designate(g, removal);
    }
    for (const m of order.slice(0, removal ? 2 : 1)) {
      g.designated.add(m.device);
      g.tried.add(m.device);
      this.send(m.ws, { t: "designate", epoch: g.epoch });
    }
    g.timer = setTimeout(() => this.designate(g, removal), this.o.designationTimeoutMs);
  }

  private commit(g: CallGroup, device: string, m: Extract<ToDs, { t: "commit" }>): void {
    const author = g.members.get(device);
    if (!author) return;
    if (m.epoch !== g.epoch || !g.designated.has(device))
      return this.send(author.ws, { t: "rejected", epoch: m.epoch });
    clearTimeout(g.timer);
    g.designated.clear();
    g.tried.clear();
    const done = g.pending.filter((p) => m.ids.includes(p.id));
    g.pending = g.pending.filter((p) => !m.ids.includes(p.id));
    const removal = done.some((p) => p.kind === "remove");
    g.epoch++;
    g.lastCommitAt = Date.now();
    this.log.push({
      at: g.lastCommitAt,
      epoch: g.epoch,
      removal,
      adds: done.filter((p) => p.kind === "add").length,
      removes: done.filter((p) => p.kind === "remove").length,
      by: device,
    });
    for (const p of done)
      if (p.kind === "remove") {
        const gone = g.members.get(p.device);
        g.members.delete(p.device);
        if (gone) this.send(gone.ws, { t: "removed" });
      }
    this.send(author.ws, { t: "accepted", epoch: g.epoch });
    for (const x of g.members.values())
      if (x !== author) this.send(x.ws, { t: "commit", epoch: g.epoch, ids: m.ids, msg: m.commit });
    for (const p of done)
      if (p.kind === "add") {
        const added = g.waiting.get(p.device);
        g.waiting.delete(p.device);
        if (!added) {
          // ушёл, пока его Add коммитили: сразу Remove
          g.pending.push({ id: this.nextId++, kind: "remove", device: p.device, publishedIn: -1 });
          continue;
        }
        g.members.set(p.device, added);
        if (m.welcome) this.send(added.ws, { t: "welcome", epoch: g.epoch, msg: m.welcome });
      }
    // следующая публикация — после того, как автор пришлёт индексы листьев новой эпохи,
    // если они нужны; для Add ждать нечего
    this.publish(g);
  }
}

// Запуск отдельным процессом на тест-сервере: ключи LiveKit — из окружения, в журнал не пишутся.
if (require.main === module) {
  const need = (name: string): string => {
    const v = process.env[name];
    if (!v) throw new Error(`не задана переменная ${name}`);
    return v;
  };
  const ds = new DeliveryService({
    port: Number(process.env.S2_DS_PORT ?? 18080),
    bind: process.env.S2_DS_BIND ?? "0.0.0.0",
    sfuPort: Number(process.env.S2_SFU_PORT ?? 17880),
    apiKey: need("S2_API_KEY"),
    apiSecret: need("S2_API_SECRET"),
    accessKey: need("S2_DS_KEY"),
  });
  void ds.start().then(() => console.log("ds готов"));
}
