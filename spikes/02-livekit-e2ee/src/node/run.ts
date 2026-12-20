// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Сценарии замеров: node dist/node/run.js <сценарий>. Итог — строки JSON и results/<имя>.json.

import { execFileSync } from "node:child_process";
import { createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Mode, PeerConfig, TapFrame } from "../shared/config";
import { CODEC_ID, codecFromMime, layoutOf, unescapeNal } from "../shared/framing";
import { ReceiveRing, TIMING } from "../shared/keyring";
import { concat, decodeHeader, deriveFrameKey, open, SUITE_AES128 } from "../shared/sframe";
import { CallAgent } from "./agent";
import { Bench, settled, sleep, stats, until, type PeerStats } from "./bench";
import { DeliveryService } from "./ds";
import { SFU_CONTAINER, type Peer } from "./host";
import { APP_ROOT, deviceId, mls, type CallDevice } from "./mls";

const name = process.argv[2] ?? "";
const env = (k: string, d: string): string => process.env[k] ?? d;
const list = (k: string, d: string): string[] => env(k, d).split(",");
const remote = process.env.S2_REMOTE;
const rows: unknown[] = [];
const out = (row: Record<string, unknown>): void => {
  rows.push(row);
  console.log(JSON.stringify(row));
};
const quant = (v: number[], p: number): number | null => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b);
  const x = s[Math.floor(p * (s.length - 1))];
  return x === undefined ? null : Math.round(x * 100) / 100;
};
const sum = (v: number[]): number => v.reduce((a, b) => a + b, 0);
type Rtp = Record<string, number & string>;
const rtp = (r: Record<string, unknown[]>, type: string): Rtp[] =>
  Object.values(r)
    .flat()
    .filter((x) => (x as Rtp).type === type) as Rtp[];
const cam = (
  over: Partial<NonNullable<PeerConfig["video"]>> = {},
): NonNullable<PeerConfig["video"]> => ({
  codec: "vp8",
  simulcast: true,
  width: 1280,
  height: 720,
  fps: 30,
  kbps: 1700,
  ...over,
});

/** Разрывы и фризы у участников за время с последнего сброса, только по трекам `from`. */
function breaks(all: PeerStats[], from: string[]): Record<string, unknown> {
  const own = (k: string): boolean => from.includes(k.split(":")[0] ?? "");
  const gaps = all.flatMap((s) =>
    Object.entries(s.audio)
      .filter(([k]) => own(k))
      .flatMap(([, a]) => a.gaps),
  );
  const stalls = all.flatMap((s) =>
    Object.entries(s.video)
      .filter(([k]) => own(k))
      .flatMap(([, v]) => v.stalls),
  );
  const tracks = all
    .flatMap((s) => s.worker?.tracks ?? [])
    .filter((t) => t.dir === "recv" && own(t.track.split(":")[1] ?? ""));
  const sound = all.flatMap((s) =>
    Object.entries(s.audio)
      .filter(([k]) => own(k))
      .map(([, a]) => a),
  );
  return {
    concealments: sum(sound.map((a) => a.concealments)),
    concealedMaxMs: Math.max(0, ...sound.map((a) => a.concealedMs)),
    keyFrameRequests: sum(tracks.map((t) => t.keyRequests)),
    gaps: gaps.length,
    gapMaxMs: Math.max(0, ...gaps.map((g) => g.ms)),
    stalls: stalls.length,
    stallMaxMs: Math.max(0, ...stalls.map((g) => g.ms)),
    held: sum(tracks.map((t) => t.held)),
    heldMaxMs: Math.max(0, ...tracks.map((t) => t.heldMaxMs)),
    replayLateMax: Math.max(0, ...all.map((s) => s.worker?.lateMax ?? 0)),
    dropped: sum(
      tracks.map((t) => t.dropBehind + t.dropTimeout + t.dropAuth + t.dropFormat + t.dropReplay),
    ),
  };
}

const firstSound = (s: PeerStats): number =>
  Math.min(...Object.values(s.audio).map((a) => a.first ?? Infinity)) - (s.marks.click ?? 0);
const firstPicture = (s: PeerStats): number =>
  Math.min(...Object.values(s.video).map((a) => a.first ?? Infinity)) - (s.marks.click ?? 0);
const steps = (s: PeerStats): Record<string, number> =>
  Object.fromEntries(
    Object.entries(s.marks)
      .filter(([k]) => k !== "click")
      .map(([k, v]) => [k, Math.round(v - (s.marks.click ?? 0))]),
  );

/** Звонок на 10: восемь стоят, двое входят и выходят. */
async function call(): Promise<void> {
  const size = Number(env("S2_SIZE", "10"));
  const electrons = Number(env("S2_ELECTRON", "3"));
  const cycles = Number(env("S2_CYCLES", "5"));
  for (const mode of list("S2_MODES", "own,lk,off") as Mode[]) {
    const b = new Bench(remote ? { remote } : {});
    await b.start();
    try {
      const room = b.room();
      const cfg = b.config(room, {
        mode,
        video: cam({ width: 640, height: 360, kbps: 450, fps: 25 }),
      });
      // домашний канал не вмещает десять исходящих камер: через сервер камеры только у окон Electron
      const cameras = Number(env("S2_CAMERAS", String(size - 2)));
      const quiet = { ...cfg, video: null };
      const steady: Peer[] = [];
      for (let i = 1; i <= size - 2; i++) {
        const p = await b.open(
          i <= electrons ? "electron" : "headless",
          `p${i}`,
          i <= cameras ? cfg : quiet,
        );
        steady.push(p);
        await p.call("join");
      }
      await settled(steady, true, cameras);
      await sleep(3000);
      const ids = steady.map((p) => p.id);
      await Promise.all(steady.map((p) => stats(p, true)));
      await sleep(10_000);
      out({
        mode,
        what: "покой",
        ...breaks(await Promise.all(steady.map((p) => stats(p, true))), ids),
      });
      const sounds: number[] = [];
      const pictures: number[] = [];
      const parts: Record<string, number[]> = {};
      const joins: PeerStats[] = [];
      const leaves: PeerStats[] = [];
      const spread: number[] = [];
      for (let c = 0; c < cycles; c++) {
        const guests: Peer[] = [];
        for (const n of [1, 2])
          guests.push(
            await b.open(
              env("S2_GUEST", "electron") as "electron" | "headless",
              `g${c}${n}`,
              remote ? quiet : cfg,
            ),
          );
        await Promise.all(steady.map((p) => stats(p, true)));
        for (const g of guests) {
          await g.call("join");
          await until("вошедший слышит", async () => Number.isFinite(firstSound(await stats(g))));
          await sleep(1500);
          const s = await stats(g);
          sounds.push(firstSound(s));
          pictures.push(firstPicture(s));
          for (const [k, v] of Object.entries(steps(s))) (parts[k] ??= []).push(v);
        }
        joins.push(...(await Promise.all(steady.map((p) => stats(p, true)))));
        for (const g of guests) {
          await g.call("leave");
          await sleep(1200);
        }
        leaves.push(...(await Promise.all(steady.map((p) => stats(p, true)))));
        await b.close(guests);
      }
      const byEpoch = new Map<number, number[]>();
      for (const p of steady)
        for (const m of p.agent?.merges ?? [])
          byEpoch.set(m.epoch, [...(byEpoch.get(m.epoch) ?? []), m.at]);
      for (const at of byEpoch.values())
        if (at.length === steady.length) spread.push(Math.max(...at) - Math.min(...at));
      out({ mode, what: "входы", events: cycles * 2, ...breaks(joins, ids) });
      out({ mode, what: "выходы", events: cycles * 2, ...breaks(leaves, ids) });
      out({
        mode,
        what: "клик → первый звук, мс",
        rttMs: Math.round(steady[0]?.agent?.rttMs ?? 0),
        p50: quant(sounds, 0.5),
        max: quant(sounds, 1),
        pictureP50: quant(pictures, 0.5),
        steps: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, quant(v, 0.5)])),
        epochSpreadP50: quant(spread, 0.5),
        epochSpreadMax: quant(spread, 1),
      });
    } finally {
      await b.stop();
    }
  }
}

/** Отстающий получатель: p3 применяет commit-ы позже остальных на lag мс. */
async function lag(): Promise<void> {
  const cycles = Number(env("S2_CYCLES", "4"));
  const b = new Bench(remote ? { remote } : {});
  await b.start();
  try {
    for (const mode of list("S2_MODES", "own,lk") as Mode[])
      for (const switchMs of list("S2_SWITCH", "150").map(Number))
        for (const lagMs of list("S2_LAG", "0,100,200,300,450,700").map(Number)) {
          const cfg = b.config(b.room(), {
            mode,
            video: cam({ width: 640, height: 360, kbps: 450 }),
            timing: { switchMs },
            transform: env("S2_TRANSFORM", "script") as "script",
          });
          const peers: Peer[] = [];
          for (const i of [1, 2, 3]) {
            const p = await b.open("electron", `p${i}`, cfg);
            if (p.agent && i === 3) p.agent.rttMs = 9999; // коммитером не назначается
            peers.push(p);
            await p.call("join");
          }
          await settled(peers, true);
          const late = peers[2] as Peer;
          if (late.agent) late.agent.o.commitDelayMs = lagMs;
          await sleep(1500);
          const onJoin: PeerStats[] = [];
          const onLeave: PeerStats[] = [];
          for (let c = 0; c < cycles; c++) {
            const g = await b.open("headless", `g${c}`, { ...cfg, video: null });
            if (g.agent) g.agent.rttMs = 9998;
            await stats(late, true);
            await g.call("join");
            await sleep(2500);
            onJoin.push(await stats(late, true));
            await g.call("leave");
            await sleep(2500);
            onLeave.push(await stats(late, true));
            await b.close([g]);
          }
          out({ mode, switchMs, lagMs, what: "вход", ...breaks(onJoin, ["p1", "p2"]) });
          out({ mode, switchMs, lagMs, what: "выход", ...breaks(onLeave, ["p1", "p2"]) });
          await b.close(peers);
        }
  } finally {
    await b.stop();
  }
}

/** Добавка к задержке и CPU: три окна, режимы чередуются. */
async function overhead(): Promise<void> {
  const rounds = Number(env("S2_ROUNDS", "5"));
  const seconds = Number(env("S2_SECONDS", "15"));
  const variants: [string, Partial<PeerConfig>][] = [
    ["off", { mode: "off" }],
    ["own", { mode: "own" }],
    ["own-streams", { mode: "own", transform: "streams" }],
    ["own-256", { mode: "own", keySize: 256 }],
    ["lk", { mode: "lk" }],
  ];
  const b = new Bench();
  await b.start();
  const got = new Map<
    string,
    {
      lat: number[];
      cpu: number[];
      med: number[];
      enc: number[];
      dec: number[];
      enc99: number[];
      dec99: number[];
      jb: number[];
    }
  >();
  try {
    for (let r = 0; r < rounds; r++)
      for (const [label, over] of r % 2 ? variants.slice().reverse() : variants) {
        const cfg = b.config(b.room(), {
          ...over,
          adaptive: false,
          dynacast: false,
          video: cam({ simulcast: false }),
        });
        const peers: Peer[] = [];
        for (const i of [1, 2, 3]) {
          const p = await b.open("electron", `p${i}`, cfg);
          peers.push(p);
          await p.call("join");
        }
        await settled(peers, true);
        await sleep(5000); // оценка полосы и буферы устанавливаются
        await Promise.all(peers.map((p) => stats(p, true)));
        const cpu0 = new Map(b.host.procs.filter((x) => x.peer).map((x) => [x.peer, x.cpuSeconds]));
        const t0 = Date.now();
        await sleep(seconds * 1000);
        const cpu1 = b.host.procs.filter((x) => x.peer);
        const dt = (Date.now() - t0) / 1000;
        const s = await Promise.all(peers.map((p) => stats(p)));
        const g = got.get(label) ?? {
          lat: [],
          cpu: [],
          med: [],
          enc: [],
          dec: [],
          enc99: [],
          dec99: [],
          jb: [],
        };
        got.set(label, g);
        const lat = s.flatMap((x) => Object.values(x.video).flatMap((v) => v.lat));
        g.lat.push(...lat);
        g.med.push(quant(lat, 0.5) ?? NaN);
        g.cpu.push(...cpu1.map((x) => ((x.cpuSeconds - (cpu0.get(x.peer) ?? 0)) / dt) * 100));
        for (const t of s.flatMap((x) => x.worker?.tracks ?? []).filter((x) => x.frames)) {
          (t.dir === "send" ? g.enc : g.dec).push(t.p50us);
          (t.dir === "send" ? g.enc99 : g.dec99).push(t.p99us);
        }
        for (const x of s.flatMap((y) => rtp(y.recv, "inbound-rtp")))
          if (x.kind === "video" && x.jitterBufferEmittedCount)
            g.jb.push(((x.jitterBufferDelay ?? 0) / x.jitterBufferEmittedCount) * 1000);
        await b.close(peers);
      }
    for (const [label, g] of got)
      out({
        variant: label,
        frames: g.lat.length,
        latencyP50: quant(g.lat, 0.5),
        latencyP95: quant(g.lat, 0.95),
        medianByRound: g.med,
        cpuPercentPerPeerP50: quant(g.cpu, 0.5),
        cpuByPeer: g.cpu.map((x) => Math.round(x * 10) / 10),
        encryptP50us: quant(g.enc, 0.5),
        encryptP99us: quant(g.enc99, 1),
        decryptP50us: quant(g.dec, 0.5),
        decryptP99us: quant(g.dec99, 1),
        jitterBufferMs: quant(g.jb, 0.5),
      });
  } finally {
    await b.stop();
  }
}

const un = (s: string): Buffer => Buffer.from(s, "base64");
/** Есть ли в `wire` после открытых байт хоть один кусок открытого кадра из 8 байт. */
function leaks(f: { clear: number; plain?: string; wire: string }): boolean {
  const plain = un(f.plain ?? "").subarray(f.clear);
  const wire = un(f.wire);
  for (let i = 0; i + 8 <= plain.length; i += 1) {
    const part = plain.subarray(i, i + 8);
    if (new Set(part).size < 4) continue; // однородное заполнение совпадает случайно
    if (wire.includes(part, f.clear)) return true;
  }
  return false;
}

/**
 * Кадр, каким его отдал SFU, расшифровывается ключом из MLS так же, как в worker-е получателя.
 * Открытый или подменённый кадр тег не пройдёт, поэтому «все расшифрованы» — и есть проверка.
 */
async function ownOpen(raw: Buffer, epoch: number, f: TapFrame): Promise<string> {
  const data = un(f.wire);
  const codec = codecFromMime(f.codec);
  const layout = codec && layoutOf(codec, f.key, data);
  if (!codec || !layout) return "format";
  const head = data.subarray(0, layout.clear);
  const body = new Uint8Array(data.subarray(layout.clear));
  const sealed = layout.annexB ? unescapeNal(head, body) : body;
  const header = sealed && decodeHeader(sealed);
  if (!sealed || !header) return "format";
  if (header.kid !== epoch % TIMING.ring) return "otherEpoch";
  try {
    const key = await deriveFrameKey(new Uint8Array(raw), header.kid, SUITE_AES128);
    await open(key, header, concat(Uint8Array.of(CODEC_ID[codec]), head), sealed);
    return "decrypted";
  } catch {
    return "auth";
  }
}
async function openAll(
  raw: Buffer,
  epoch: number,
  frames: TapFrame[],
): Promise<Record<string, number>> {
  const n: Record<string, number> = { decrypted: 0, auth: 0, format: 0, otherEpoch: 0 };
  for (const f of frames) {
    const r = await ownOpen(raw, epoch, f);
    n[r] = (n[r] ?? 0) + 1;
  }
  return n;
}
type Keyed = {
  mediaKey(d: string, e: string): Buffer;
  device: { epoch(g: Buffer): number };
  group: Buffer;
};

/** Что видит SFU: наблюдатель получает кадры ровно такими, какими их отдаёт сервер. */
async function leak(): Promise<void> {
  const b = new Bench();
  await b.start();
  try {
    for (const mode of ["own", "lk", "off"] as Mode[])
      for (const codec of ["vp8", "vp9", "h264", "h265"] as const)
        for (const strip of codec === "vp8" ? [false, true] : [false]) {
          const room = b.room();
          const video = cam(
            codec === "vp9"
              ? { codec, simulcast: false, svc: "L3T3_KEY" }
              : { codec, simulcast: false },
          );
          const tap = 150;
          const base = {
            mode,
            video,
            tap,
            adaptive: false,
            stripAudioLevel: strip,
          };
          const sender = await b.open("electron", "p1", b.config(room, base));
          const eye = await b.open(
            "electron",
            "eye",
            b.config(room, { ...base, mode: "own", video: null, audio: false, observe: true }),
          );
          await eye.call("join");
          await sender.call("join");
          await sleep(6000);
          const [a, o] = await Promise.all([stats(sender), stats(eye)]);
          const seen = o.worker?.taps ?? [];
          const sent = a.worker?.taps ?? [];
          const row: Record<string, unknown> = {
            mode,
            codec,
            stripAudioLevel: strip,
            sfuFrames: seen.length,
            loudnessSeenBySfu: o.speakers,
          };
          if (mode === "own") {
            const wires = new Map(sent.map((f) => [f.wire, f]));
            // SVC: SFU вправе отбросить слои; сверяются кадры, дошедшие без изменений
            const same = seen
              .map((f) => wires.get(f.wire))
              .filter((f): f is TapFrame => f !== undefined);
            row.byteIdentical = same.length;
            row.withPlaintext = same.filter(leaks).length;
            const k = eye.agent as unknown as Keyed;
            const enc = Object.keys(a.sent)[0]?.split(".")[1] ?? "";
            row.sfuFramesOpened = await openAll(
              k.mediaKey("p1", enc),
              k.device.epoch(k.group),
              seen,
            );
            row.clearBytes = Object.fromEntries(
              ["audio", "video"].map((k) => [
                k,
                [...new Set(sent.filter((f) => f.kind === k).map((f) => f.clear))]
                  .sort((x, y) => x - y)
                  .slice(0, 8),
              ]),
            );
            row.audioCodec = [
              ...new Set(sent.filter((f) => f.kind === "audio").map((f) => f.codec)),
            ];
          } else {
            const raw = (
              eye.agent as unknown as { mediaKey(d: string, e: string): Buffer }
            ).mediaKey("p1", Object.keys(a.sent)[0]?.split(".")[1] ?? "");
            row.decryptedByLkFormat = seen.filter((f) => lkOpen(raw, un(f.wire), f)).length;
          }
          out(row);
          await b.close([eye, sender]);
        }
  } finally {
    await b.stop();
  }
}

/** Формат кадра livekit-client: заголовок, шифртекст AES-GCM, IV, длина IV, индекс ключа. */
function lkOpen(raw: Buffer, wire: Buffer, f: TapFrame): boolean {
  const key = Buffer.from(hkdfSync("sha256", raw, "LKFrameEncryptionKey", Buffer.alloc(128), 16));
  const ivLen = wire[wire.length - 2] ?? 0;
  if (ivLen !== 12 || wire.length < 32) return false;
  const iv = wire.subarray(wire.length - 14, wire.length - 2);
  for (let clear = f.kind === "audio" ? 1 : 0; clear < Math.min(120, wire.length - 30); clear++) {
    const body = wire.subarray(clear, wire.length - 14);
    const d = createDecipheriv("aes-128-gcm", key, iv);
    d.setAAD(wire.subarray(0, clear));
    d.setAuthTag(body.subarray(body.length - 16));
    try {
      d.update(body.subarray(0, body.length - 16));
      d.final();
      return true;
    } catch {
      // другая длина открытой части
    }
  }
  return false;
}

/** Сервер объявляет трек незашифрованным и подсовывает открытый звук от имени участника. */
async function spoof(): Promise<void> {
  const b = new Bench();
  await b.start();
  try {
    for (const mode of ["lk", "own"] as Mode[])
      // «раньше»: открытые кадры уже идут, когда остальные подключаются
      for (const order of ["позже", "раньше"]) {
        const room = b.room();
        const enterFake = async (): Promise<Peer> => {
          const p = await b.open("electron", "p3", b.config(room, { mode: "off", video: cam() }));
          await p.call("join");
          await sleep(order === "раньше" ? 2000 : 0);
          return p;
        };
        const early = order === "раньше" ? await enterFake() : undefined;
        const a = await b.open("electron", "p1", b.config(room, { mode }));
        const v = await b.open("electron", "p2", b.config(room, { mode }));
        for (const p of [a, v]) await p.call("join");
        const fake = early ?? (await enterFake());
        await sleep(5000);
        const s = await stats(v);
        const key = Object.keys(s.audio).find((k) => k.startsWith("p3:"));
        const pic = Object.keys(s.video).find((k) => k.startsWith("p3:"));
        out({
          mode,
          fakeJoined: order,
          openAudioPlayed: !!key && s.audio[key]?.first !== null,
          openVideoShown: !!pic && (s.video[pic]?.frames ?? 0) > 0,
          honestAudioPlayed: Object.entries(s.audio).some(
            ([k, x]) => k.startsWith("p1:") && x.first !== null,
          ),
          droppedFrames: sum(
            (s.worker?.tracks ?? [])
              .filter((t) => t.track.includes("p3"))
              .map((t) => t.dropFormat + t.dropAuth + t.dropTimeout + t.dropBehind),
          ),
        });
        await b.close([a, v, fake]);
      }
  } finally {
    await b.stop();
  }
}

/**
 * Запасной кодек: зритель без H.265 вынуждает сервер запросить у отправителя VP8. Без преобразования
 * при создании (`guard: false`) шифратор об этом отправителе не знает — это контрольный прогон.
 * p2 расшифровывает или отбрасывает каждый кадр; наблюдатель считает, сколько кадров отдал сервер.
 * Картинка у зрителя без ключей ничего не доказывает: декодер VP8 показывает и шифртекст.
 */
async function backup(): Promise<void> {
  const b = new Bench();
  await b.start();
  try {
    for (const [guard, legacyFlag, backupCodec] of [
      [false, false, true],
      [false, true, true],
      [true, false, true],
      [true, false, false],
    ] as const) {
      const room = b.room();
      const s = await b.open(
        "electron",
        "p1",
        b.config(room, { video: cam({ codec: "h265" }), guard, legacyFlag, backupCodec }),
      );
      const r = await b.open("headless", "p2", b.config(room, {}));
      const eye = await b.open(
        "headless",
        "eye",
        b.config(room, { audio: false, observe: true, tap: 5000 }),
      );
      for (const p of [s, r, eye]) await p.call("join");
      const vp8 = async (): Promise<number> =>
        sum(
          (await stats(s)).senders
            .filter((x) => x.codec.toLowerCase() === "video/vp8")
            .map((x) => x.packetsSent),
        );
      await until("запасной кодек", async () => (await vp8()) > 200, 15_000).catch(() => 0);
      const [tx, rx, ex] = await Promise.all([stats(s), stats(r), stats(eye)]);
      const video = (rx.worker?.tracks ?? []).filter(
        (t) => t.dir === "recv" && t.track.includes(":cam."),
      );
      out({
        guard,
        legacyFlag,
        backupCodec,
        videoPacketsSent: Object.fromEntries(
          tx.senders
            .filter((x) => x.kind === "video" && x.packetsSent > 0)
            .map((x) => [x.codec, x.packetsSent]),
        ),
        framesFromSfu: (ex.worker?.taps ?? []).filter((f) => f.kind === "video").length,
        decrypted: sum(video.map((t) => t.frames)),
        rejected: {
          format: sum(video.map((t) => t.dropFormat)),
          auth: sum(video.map((t) => t.dropAuth)),
          timeout: sum(video.map((t) => t.dropTimeout)),
          behind: sum(video.map((t) => t.dropBehind)),
          replay: sum(video.map((t) => t.dropReplay)),
        },
        events: [...tx.events, ...rx.events].slice(0, 4),
      });
      await b.close([s, r, eye]);
    }
  } finally {
    await b.stop();
  }
}

/** Качество под E2EE: слои, adaptive stream, dynacast, RED, FEC, DTX, кодировщик. */
async function quality(): Promise<void> {
  const b = new Bench();
  await b.start();
  /** Размер, который держится 1,5 с подряд; `differs` — ждать смены прежнего, не дольше 12 с. */
  const sizeNow = async (p: Peer, differs = ""): Promise<string> => {
    const end = Date.now() + 12_000;
    let last = "";
    for (;;) {
      await stats(p, true);
      await sleep(1500);
      const v = Object.values((await stats(p)).video)[0];
      const all = Object.entries(v?.sizes ?? {});
      const now = all.length === 1 && all[0] ? all[0][0] : "";
      if (now) last = `${now}@${Math.round((all[0]?.[1] ?? 0) / 1.5)}`;
      if ((now && now !== differs) || Date.now() > end) return last || "нет";
    }
  };
  const bare = (s: string): string => s.split("@")[0] ?? "";
  const encoded = async (p: Peer): Promise<number> =>
    sum(
      rtp((await stats(p)).sent, "outbound-rtp")
        .filter((x) => x.kind === "video")
        .map((x) => x.framesEncoded ?? 0),
    );
  try {
    for (const mode of list("S2_MODES", "own,lk,off") as Mode[]) {
      const part = env("S2_PART", "video,audio");
      for (const v of !part.includes("video")
        ? []
        : [
            cam(),
            cam({ codec: "h264" }),
            cam({ codec: "h264", simulcast: false, kbps: 4000 }),
            cam({ codec: "h265" }),
            cam({ codec: "vp9", simulcast: false, svc: "L3T3_KEY" }),
          ]) {
        const row: Record<string, unknown> = {
          mode,
          codec: v.codec,
          layers: v.svc ?? (v.simulcast ? "simulcast" : "один"),
        };
        // переключение слоёв вручную
        let room = b.room();
        let s = await b.open("electron", "p1", b.config(room, { mode, video: v, adaptive: false }));
        let r = await b.open("electron", "p2", b.config(room, { mode, adaptive: false }));
        for (const p of [s, r]) await p.call("join");
        await until(
          "видео",
          async () => Object.values((await stats(r)).video).some((x) => x.first !== null),
          20_000,
        );
        // оценка полосы растёт до верхнего слоя
        await until(
          "верхний слой",
          async () => bare(await sizeNow(r, "320x180")) === "1280x720",
          30_000,
        ).catch(() => undefined);
        const layers: Record<string, string> = { high: await sizeNow(r) };
        let prev = bare(layers.high ?? "");
        for (const q of ["low", "medium", "high"]) {
          await r.call("quality", q);
          const got = await sizeNow(r, prev);
          prev = bare(got);
          layers[q === "high" ? "highAgain" : q] = got;
        }
        row.layersByRequest = layers;
        const st = await stats(s);
        row.encoder = rtp(st.sent, "outbound-rtp")
          .filter((x) => x.kind === "video" && x.framesEncoded)
          .map(
            (x) =>
              `${x.frameWidth ?? "?"}: ${x.encoderImplementation ?? "?"}${x.powerEfficientEncoder ? " (аппаратный)" : ""}`,
          );
        row.audioCodec = rtp(st.sent, "codec")
          .filter((x) => String(x.mimeType).startsWith("audio"))
          .map((x) => `${x.mimeType} ${x.sdpFmtpLine ?? ""}`);
        // dynacast: получатель отписался — кодирование останавливается
        await r.call("subscribeVideo", false);
        const t0 = Date.now();
        let x0 = await encoded(s);
        await until(
          "кодирование остановилось",
          async () => {
            await sleep(1000);
            const x1 = await encoded(s);
            const idle = x1 === x0;
            x0 = x1;
            return idle;
          },
          20_000,
        ).then(
          () => (row.dynacastStoppedAfterMs = Date.now() - t0),
          () => (row.dynacastStoppedAfterMs = null),
        );
        await b.close([s, r]);
        // adaptive stream: слой следует за размером плитки
        room = b.room();
        s = await b.open("electron", "p1", b.config(room, { mode, video: v }));
        r = await b.open("electron", "p2", b.config(room, { mode }));
        for (const p of [s, r]) await p.call("join");
        await until(
          "видео",
          async () => Object.values((await stats(r)).video).some((x) => x.first !== null),
          20_000,
        );
        const small = await sizeNow(r, "1280x720");
        await r.call("show", true);
        row.adaptive = { small, big: await sizeNow(r, bare(small)) };
        await b.close([s, r]);
        out(row);
      }
      // DTX и RED: звук с паузами
      for (const a of !part.includes("audio")
        ? []
        : [
            { dtx: true, red: true, undeclared: false },
            { dtx: true, red: true, undeclared: true },
            { dtx: true, red: false, undeclared: true },
            { dtx: false, red: false, undeclared: true },
          ]) {
        if (mode === "lk" && a.undeclared) continue;
        const room = b.room();
        const s = await b.open("electron", "p1", b.config(room, { mode, speech: true, ...a }));
        const r = await b.open("electron", "p2", b.config(room, { mode }));
        for (const p of [s, r]) await p.call("join");
        await sleep(3000);
        const o0 = rtp((await stats(s)).sent, "outbound-rtp")[0];
        await sleep(8000);
        const st = await stats(s);
        const o1 = rtp(st.sent, "outbound-rtp")[0];
        out({
          mode,
          audio: a,
          codec: rtp(st.sent, "codec").map((x) => `${x.mimeType} ${x.sdpFmtpLine ?? ""}`),
          packetsPerSecond: Math.round(((o1?.packetsSent ?? 0) - (o0?.packetsSent ?? 0)) / 8),
          kbps: Math.round((((o1?.bytesSent ?? 0) - (o0?.bytesSent ?? 0)) * 8) / 8000),
          heard: Object.values((await stats(r)).audio).some((x) => x.first !== null),
        });
        await b.close([s, r]);
      }
    }
  } finally {
    await b.stop();
  }
}

/** Потери от сервера к участникам: LiveKit в контейнере, netem в его сети. */
async function loss(): Promise<void> {
  const b = new Bench({ sfu: { docker: true } });
  await b.start();
  const percent = env("S2_LOSS", "5");
  // потери вносит соседний контейнер в сети сервера; сигналинг по TCP их переживает
  execFileSync("docker", [
    "build",
    "-q",
    "-t",
    "s2-netem",
    "-f",
    join(APP_ROOT, "deploy", "netem.Dockerfile"),
    join(APP_ROOT, "deploy"),
  ]);
  const netem = (...args: string[]): void =>
    void execFileSync("docker", [
      "run",
      "--rm",
      "--cap-add",
      "NET_ADMIN",
      "--network",
      `container:${SFU_CONTAINER}`,
      "s2-netem",
      "qdisc",
      ...args,
    ]);
  netem("add", "dev", "eth0", "root", "netem", "loss", `${percent}%`);
  try {
    for (const mode of ["off", "own", "lk"] as Mode[])
      for (const undeclared of mode === "own" ? [false, true] : [false]) {
        const room = b.room();
        const cfg = b.config(room, { mode, undeclared, adaptive: false, video: cam() });
        const peers: Peer[] = [];
        for (const i of [1, 2]) {
          const p = await b.open("electron", `p${i}`, cfg);
          peers.push(p);
          await p.call("join");
        }
        await settled(peers, true);
        await sleep(6000);
        const rx = peers[1] as Peer;
        const pick = (s: PeerStats, kind: string): Rtp =>
          rtp(s.recv, "inbound-rtp").find((x) => x.kind === kind) ?? ({} as Rtp);
        const a = await stats(rx, true);
        await sleep(20_000);
        const z = await stats(rx);
        const d = (kind: string, f: string): number =>
          (pick(z, kind)[f] ?? 0) - (pick(a, kind)[f] ?? 0);
        out({
          mode,
          undeclared,
          lossPercent: Number(percent),
          codec: rtp(z.recv, "codec").map((x) => x.mimeType),
          video: {
            packets: d("video", "packetsReceived"),
            lost: d("video", "packetsLost"),
            nack: d("video", "nackCount"),
            rtx: d("video", "retransmittedPacketsReceived"),
            pli: d("video", "pliCount"),
            freezes: d("video", "freezeCount"),
            fps: Math.round(d("video", "framesDecoded") / 20),
          },
          audio: {
            packets: d("audio", "packetsReceived"),
            lost: d("audio", "packetsLost"),
            fec: d("audio", "fecPacketsReceived"),
            concealedPercent:
              Math.round(
                (d("audio", "concealedSamples") / Math.max(1, d("audio", "totalSamplesReceived"))) *
                  10000,
              ) / 100,
          },
          ...breaks([z], ["p1"]),
        });
        await b.close(peers);
      }
  } finally {
    await b.stop();
  }
}

/**
 * Время входа и задержка. Варианты идут вперемежку, кругами: так перемены в сети достаются всем.
 * `direct` — одно соединение, `direct-2pc` — два, `turn-udp` и `turn-tls` — через TURN.
 */
async function enter(): Promise<void> {
  const ice = (k: string): RTCIceServer[] | undefined =>
    process.env[k] ? (JSON.parse(process.env[k]) as RTCIceServer[]) : undefined;
  const variants: Record<string, Partial<PeerConfig>> = {
    direct: {},
    "direct-2pc": { singlePc: false },
    "turn-udp": { relayOnly: true, iceServers: ice("S2_ICE_UDP") ?? [] },
    "turn-tls": { relayOnly: true, iceServers: ice("S2_ICE_TLS") ?? [] },
  };
  const names = list("S2_VARIANTS", "direct,direct-2pc");
  // малый трафик: видео шлёт только p1 — для сети, которая под нагрузкой теряет пакеты
  const light = env("S2_LIGHT", "") === "1";
  const total = new Map<string, { sounds: number[]; lat: number[] }>();
  const b = new Bench(remote ? { remote } : {});
  await b.start();
  try {
    for (let round = 1; round <= Number(env("S2_ROUNDS", "3")); round++)
      for (const label of round % 2 ? names : names.slice().reverse()) {
        const cfg = b.config(b.room(), {
          mode: env("S2_MODE", "own") as Mode,
          ...variants[label],
          video: light
            ? cam({ width: 320, height: 180, kbps: 100, fps: 15, simulcast: false })
            : cam({ width: 640, height: 360, kbps: 450 }),
        });
        const base: Peer[] = [];
        try {
          for (const id of ["p1", "p2"]) {
            const p = await b.open(
              "electron",
              id,
              light && id !== "p1" ? { ...cfg, video: null } : cfg,
            );
            base.push(p);
            await p.call("join");
          }
          await settled(base, !light);
          const sounds: number[] = [];
          const parts: Record<string, number[]> = {};
          let path: unknown;
          for (let i = 0; i < Number(env("S2_CYCLES", "5")); i++) {
            const g = await b.open("electron", `g${i}`, light ? { ...cfg, video: null } : cfg);
            await g.call("join");
            await until("звук", async () => Number.isFinite(firstSound(await stats(g))));
            const s = await stats(g);
            sounds.push(firstSound(s));
            for (const [k, v] of Object.entries(steps(s))) (parts[k] ??= []).push(v);
            path = s.path.map(
              (x) =>
                `${x.local?.["candidateType"]}/${x.local?.["relayProtocol"] ?? x.local?.["protocol"]}`,
            );
            await b.close([g]);
            await sleep(500);
          }
          await sleep(light ? 1000 : 3000);
          const a = await Promise.all(base.map((p) => stats(p, true)));
          await sleep(light ? 6000 : 15_000);
          const s = await Promise.all(base.map((p) => stats(p)));
          const lat = s.flatMap((x) => Object.values(x.video).flatMap((v) => v.lat));
          const packets = (all: PeerStats[], f: string): number =>
            sum(all.flatMap((x) => rtp(x.recv, "inbound-rtp")).map((x) => x[f] ?? 0));
          const lost = packets(s, "packetsLost") - packets(a, "packetsLost");
          const got = packets(s, "packetsReceived") - packets(a, "packetsReceived");
          out({
            label,
            round,
            path,
            rttDsMs: Math.round(base[0]?.agent?.rttMs ?? 0),
            rttMediaMs: Math.round((s[0]?.path[0]?.rtt ?? 0) * 1000),
            // счётчики обнуляются, если участник переподключился: тогда доля неизвестна
            lossPercent:
              lost < 0 || got <= 0 ? null : Math.round((lost / (lost + got)) * 10000) / 100,
            joins: sounds.length,
            firstSoundP50: quant(sounds, 0.5),
            firstSoundMax: quant(sounds, 1),
            steps: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, quant(v, 0.5)])),
            videoLatencyP50: quant(lat, 0.5),
            videoLatencyP95: quant(lat, 0.95),
            ...breaks(s, ["p1", "p2"]),
          });
          const t = total.get(label) ?? { sounds: [], lat: [] };
          t.sounds.push(...sounds);
          t.lat.push(...lat);
          total.set(label, t);
        } catch (e) {
          // сеть подвела один круг: он записан как сбой, остальные идут дальше
          out({ label, round, error: String(e).split("\n")[0] });
        } finally {
          await b.close([...b.host.peers.values()]);
        }
      }
    for (const [label, t] of total)
      out({
        label,
        what: "все круги",
        joins: t.sounds.length,
        firstSoundP50: quant(t.sounds, 0.5),
        firstSoundMax: quant(t.sounds, 1),
        videoLatencyP50: quant(t.lat, 0.5),
        videoLatencyP95: quant(t.lat, 0.95),
      });
  } finally {
    await b.stop();
  }
}

/** Группа без медиа: сбой коммитера и массовый выход. */
async function agents(): Promise<void> {
  const ds = new DeliveryService({
    port: 18092,
    bind: "127.0.0.1",
    sfuPort: 1,
    apiKey: "k",
    apiSecret: "s",
  });
  await ds.start();
  const make = async (room: string, n: number, leg: number): Promise<CallAgent[]> => {
    const all: CallAgent[] = [];
    for (let i = 0; i < n; i++) all.push(new CallAgent(`${room}-${i}`, { legDelayMs: leg }));
    await Promise.all(all.map((a) => a.connect("ws://127.0.0.1:18092/ds")));
    all.forEach((a, i) => a.join(room, i.toString(16).padStart(16, "0")));
    await until(
      "все в группе",
      () =>
        all.every(
          (a) => a.merges.length > 0 && a.merges.at(-1)?.epoch === all[0]?.merges.at(-1)?.epoch,
        ),
      60_000,
    );
    await sleep(500);
    return all;
  };
  for (const leg of [10, 50])
    for (const silent of [0, 1, 2]) {
      const g = await make(`f${leg}${silent}`, 5, leg);
      // DS назначает по возрастанию RTT: молчат первые кандидаты, уходит последний
      const stay = g.slice(0, 4).sort((a, b) => a.rttMs - b.rttMs);
      stay.forEach((a, i) => (a.o.ignoreDesignations = i < silent ? 1 : 0));
      const t0 = performance.timeOrigin + performance.now();
      const before = stay.map((a) => a.merges.length);
      g[4]?.leave();
      await until(
        "Remove применён",
        () => stay.every((a, i) => a.merges.length > (before[i] ?? 0)),
        10_000,
      );
      out({
        what: "сбой коммитера",
        rttMs: leg * 2,
        silent,
        removeAppliedMs: Math.round(
          Math.max(...g.slice(0, 4).map((a) => (a.merges.at(-1)?.at ?? 0) - t0)),
        ),
        pauses: sum(g.slice(0, 4).map((a) => a.pauses)),
      });
      g.forEach((a) => a.close());
    }
  for (const leg of [2, 10, 50])
    for (const gapMs of [0, 10, 30]) {
      const g = await make(`m${leg}${gapMs}`, 40, leg);
      const stay = g[0] as CallAgent;
      const from = stay.merges.length;
      for (const a of g.slice(1, 36)) {
        a.leave();
        if (gapMs) await sleep(gapMs);
      }
      await until(
        "остались пятеро",
        () =>
          (
            stay as unknown as { device: { members(g: Buffer): string[] }; group: Buffer }
          ).device.members((stay as unknown as { group: Buffer }).group).length <= 5,
        30_000,
      );
      await sleep(300);
      const m = stay.merges.slice(from);
      const span = ((m.at(-1)?.at ?? 0) - (m[0]?.at ?? 0)) / 1000;
      const worst = Math.max(
        ...m.map((x) => m.filter((y) => y.at >= x.at && y.at < x.at + TIMING.holdMs).length),
      );
      // перед выходом — девять входов по 4 в секунду: худший случай для кольца
      const over = (minGap: number, size: number, joins = 0): number => {
        const ring = new ReceiveRing<number>({ ...TIMING, ring: size });
        const t0 = m[0]?.at ?? 0;
        for (let j = 0; j < joins; j++) ring.advance(j, false, t0 - (joins - j) * 250);
        let last = -Infinity;
        let shift = 0;
        m.forEach((x, i) => {
          // наименьший промежуток между commit-ами сдвигает следующие
          const at = Math.max(x.at + shift, last + minGap);
          shift = at - x.at;
          last = at;
          ring.advance(joins + i, x.removal, at);
        });
        return ring.overruns;
      };
      out({
        what: "массовый выход 35 из 40",
        rttMs: leg * 2,
        gapMs,
        commits: m.length,
        perSecond: span ? Math.round(m.length / span) : null,
        epochsPer500ms: worst,
        erasedEarly: {
          ring16: over(0, 16),
          ring16With50ms: over(50, 16),
          ring32: over(0, 32),
          ring64: over(0, 64),
        },
        erasedEarlyAfterJoins: {
          ring16: over(0, 16, 9),
          ring16With50ms: over(50, 16, 9),
          ring32: over(0, 32, 9),
          ring64: over(0, 64, 9),
        },
      });
      g.forEach((a) => a.close());
    }
  ds.stop();
}

/**
 * Откуда задержка видео при одном соединении: RTT 70 мс даёт netem, канал и порт одни и те же,
 * меняются только число соединений и доля потерь.
 */
async function jitter(): Promise<void> {
  const b = new Bench({ sfu: { docker: true } });
  await b.start();
  const delay = env("S2_DELAY", "70ms");
  execFileSync("docker", [
    ...["build", "-q", "-t", "s2-netem"],
    ...["-f", join(APP_ROOT, "deploy", "netem.Dockerfile"), join(APP_ROOT, "deploy")],
  ]);
  const netem = (loss: string): void =>
    void execFileSync("docker", [
      ...["run", "--rm", "--cap-add", "NET_ADMIN", "--network", `container:${SFU_CONTAINER}`],
      ...["s2-netem", "qdisc", "replace", "dev", "eth0", "root", "netem", "limit", "10000"],
      ...["delay", delay, "loss", `${loss}%`],
    ]);
  const cases = list("S2_MODES", "off,own").flatMap((mode) =>
    list("S2_LOSS", "0,1").flatMap((loss) =>
      [true, false].map((singlePc) => ({ mode: mode as Mode, loss, singlePc })),
    ),
  );
  try {
    for (let round = 1; round <= Number(env("S2_ROUNDS", "2")); round++)
      for (const c of round % 2 ? cases : cases.slice().reverse()) {
        netem(c.loss);
        const cfg = b.config(b.room(), {
          mode: c.mode,
          singlePc: c.singlePc,
          adaptive: false,
          video: cam({ width: 320, height: 180, kbps: 100, fps: 15, simulcast: false }),
        });
        const peers: Peer[] = [];
        for (const i of [1, 2]) {
          // как в замере через тест-сервер: видео шлёт только p1
          const p = await b.open("electron", `p${i}`, i === 1 ? cfg : { ...cfg, video: null });
          peers.push(p);
          await p.call("join");
        }
        await settled(peers, false);
        await sleep(12_000);
        const rx = peers[1] as Peer;
        const video = (s: PeerStats): Rtp =>
          rtp(s.recv, "inbound-rtp").find((x) => x.kind === "video") ?? ({} as Rtp);
        const a = video(await stats(rx, true));
        await sleep(12_000);
        const s = await stats(rx);
        const z = video(s);
        const frames = (z.jitterBufferEmittedCount ?? 0) - (a.jitterBufferEmittedCount ?? 0);
        const perFrame = (f: string): number =>
          Math.round((((z[f] ?? 0) - (a[f] ?? 0)) / Math.max(1, frames)) * 1000);
        const lat = Object.values(s.video).flatMap((v) => v.lat);
        out({
          ...c,
          round,
          frames,
          nackTotal: z.nackCount ?? 0,
          videoLatencyP50: quant(lat, 0.5),
          videoLatencyP95: quant(lat, 0.95),
          jitterBufferMs: perFrame("jitterBufferDelay"),
          jitterBufferTargetMs: perFrame("jitterBufferTargetDelay"),
          rttMs: s.path.map((x) => Math.round((x.rtt ?? 0) * 1000)),
        });
        await b.close(peers);
      }
  } finally {
    await b.stop();
  }
}

/**
 * Вопрос №84, 12 часов звонка в сжатом времени: настоящая группа MLS, кольцо ключей получателя.
 * А — новый шифратор сразу берёт последнюю эпоху; Б — получатель хранит секрет прошлых эпох,
 * пока живут их ключи, и выводит ключ нового шифратора для каждой из них.
 */
async function soak(): Promise<void> {
  const variant = env("S2_VARIANT", "A");
  const hours = Number(env("S2_HOURS", "12"));
  const size = Number(env("S2_SIZE", "10"));
  const epochEvery = Number(env("S2_EPOCH_S", "10")) * 1000;
  const restartEvery = Number(env("S2_RESTART_S", "4")) * 1000;
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const group = Buffer.from("s2-soak");
  const signer = new mls.DeliverySigner("ds");
  const members = Array.from({ length: size }, (_, i) => new mls.CallDevice(`p${i}`));
  const [first, me] = members as [CallDevice, CallDevice];
  first.createGroup(group, signer.publicInfo());
  let spent = 0;
  const timed = <T>(f: () => T): T => {
    const t0 = performance.now();
    const r = f();
    spent += performance.now() - t0;
    return r;
  };
  let inside = [first];
  const step = (proposal: Buffer, added?: CallDevice): void => {
    for (const m of inside) m === me ? timed(() => m.receive(proposal)) : m.receive(proposal);
    const c = first.commitPending(group);
    first.mergePending(group);
    for (const m of inside)
      if (m !== first) m === me ? timed(() => m.receive(c.commit)) : m.receive(c.commit);
    if (added && c.welcome) {
      added.join(c.welcome);
      inside.push(added);
    }
  };
  for (const m of members.slice(1))
    step(signer.proposeAdd(group, first.epoch(group), m.keyPackage()), m);

  const ring = new ReceiveRing<Buffer>(TIMING);
  const encryptors = new Map(members.map((_, i) => [`p${i}`, randomBytes(8)]));
  const past: { epoch: number; secret: Buffer; until: number }[] = [];
  let secret: Buffer = Buffer.alloc(0);
  let derived = 0;
  let pastMax = 0;
  const key = (dev: string, enc: Buffer): Buffer => {
    derived++;
    return me.mediaKey(group, deviceId(dev), 1, enc);
  };
  const enter = (now: number, removal: boolean): void => {
    const epoch = me.epoch(group);
    if (variant === "B") {
      const until = now + (removal ? TIMING.holdMs : TIMING.overlapMs);
      for (const p of past) p.until = Math.min(p.until, until);
      if (secret.length) past.push({ epoch: epoch - 1, secret, until });
      // отдельный секрет эпохи: сам exporter прошлой эпохи MLS не хранит
      secret = me.mediaKey(group, Buffer.alloc(16), 2, Buffer.alloc(8));
    }
    ring.advance(epoch, removal, now);
    for (const [d, e] of encryptors) ring.set(epoch, d + e.toString("hex"), key(d, e));
  };
  const expire = (now: number): void => {
    while (past[0] && past[0].until <= now) past.shift()?.secret.fill(0);
    ring.expire(now);
  };
  enter(0, false);
  let guest: CallDevice | undefined;
  let epochs = 0;
  let restarts = 0;
  let nextEpoch = epochEvery;
  let nextRestart = restartEvery;
  const report = async (hour: number): Promise<void> => {
    // память ушедших гостей освобождает финализатор, ему нужен оборот цикла событий
    gc();
    await sleep(50);
    gc();
    const m = process.memoryUsage();
    out({
      variant,
      hour,
      epochs,
      restarts,
      keysDerived: derived,
      clientCpuMs: Math.round(spent),
      rssMb: Math.round(m.rss / 1e5) / 10,
      heapMb: Math.round(m.heapUsed / 1e5) / 10,
      ringSlots: ring.size(hour * 3_600_000),
      pastSecretsMax: pastMax,
    });
  };
  let hour = 0;
  const end = hours * 3_600_000;
  while (Math.min(nextEpoch, nextRestart) <= end) {
    const now = Math.min(nextEpoch, nextRestart);
    while (now > hour * 3_600_000) await report(hour++);
    if (now === nextEpoch) {
      nextEpoch += epochEvery;
      const leaving = guest;
      if (leaving) {
        inside = inside.filter((m) => m !== leaving);
        step(signer.proposeRemove(group, first.epoch(group), first.leafIndex(group, "guest")));
        encryptors.delete("guest");
        guest = undefined;
      } else {
        guest = new mls.CallDevice("guest");
        encryptors.set("guest", randomBytes(8));
        step(signer.proposeAdd(group, first.epoch(group), guest.keyPackage()), guest);
      }
      epochs++;
      timed(() => {
        expire(now);
        enter(now, Boolean(leaving));
      });
    }
    if (now === nextRestart) {
      nextRestart += restartEvery;
      const dev = `p${2 + (restarts++ % (size - 2))}`;
      const enc = randomBytes(8);
      encryptors.set(dev, enc);
      timed(() => {
        expire(now);
        const id = dev + enc.toString("hex");
        ring.set(me.epoch(group), id, key(dev, enc));
        for (const p of past) {
          derived++;
          ring.set(p.epoch, id, Buffer.from(hkdfSync("sha256", p.secret, enc, deviceId(dev), 32)));
        }
      });
      pastMax = Math.max(pastMax, past.length);
    }
  }
  await report(hours);
}

/** Долгий звонок в окнах: двое стоят, гость входит и выходит; растут ли память и CPU. */
async function churn(): Promise<void> {
  const b = new Bench();
  await b.start();
  const cycles = Number(env("S2_CYCLES", "150"));
  const every = Number(env("S2_EVERY", "25"));
  try {
    for (const mode of list("S2_MODES", "own,off") as Mode[]) {
      const cfg = b.config(b.room(), { mode, video: cam({ width: 640, height: 360, kbps: 450 }) });
      const base: Peer[] = [];
      for (const id of ["p1", "p2"]) {
        const p = await b.open("electron", id, cfg);
        base.push(p);
        await p.call("join");
      }
      await settled(base, true);
      const report = async (n: number): Promise<void> => {
        // нагрузка меряется в покое, между входами
        await sleep(2500);
        const cpu0 = new Map(b.host.procs.map((x) => [x.peer, x.cpuSeconds]));
        const t0 = Date.now();
        await sleep(8000);
        const dt = (Date.now() - t0) / 1000;
        const s = await Promise.all(base.map((p) => stats(p, true)));
        const own = b.host.procs.filter((x) => base.some((p) => p.id === x.peer));
        out({
          mode,
          cycles: n,
          epochs: n * 2,
          cpuPercent: own.map((x) =>
            Math.round(((x.cpuSeconds - (cpu0.get(x.peer) ?? 0)) / dt) * 100),
          ),
          memoryMb: own.map((x) => x.memoryMb),
          workerTracks: s.map((x) => x.worker?.tracks.length ?? 0),
          ringSlots: s.map((x) => x.worker?.slots ?? 0),
          ...breaks(s, ["p1", "p2"]),
        });
      };
      await report(0);
      for (let i = 1; i <= cycles; i++) {
        const g = await b.open("headless", `g${i}`, cfg);
        await g.call("join");
        await until("звук", async () => Number.isFinite(firstSound(await stats(g))));
        await b.close([g]);
        if (i % every === 0) await report(i);
      }
      await b.close(base);
    }
  } finally {
    await b.stop();
  }
}

/**
 * ADR-0035 п. 3: n-я установка преобразования бросает исключение (так бывает в Chromium). Окно
 * обязано закрыть соединение; всё, что успело дойти до SFU, должно расшифроваться ключом из MLS.
 */
async function failsafe(): Promise<void> {
  const b = new Bench();
  await b.start();
  try {
    for (const n of list("S2_BREAK", "1,2,3").map(Number)) {
      const room = b.room();
      const watch = { audio: false, video: null, observe: true, tap: 5000 };
      const eye = await b.open("electron", "eye", b.config(room, watch));
      const p1 = await b.open(
        "electron",
        "p1",
        b.config(room, { video: cam({ simulcast: false }), breakTransform: n, tap: 5000 }),
      );
      await eye.call("join");
      const join = await p1.call("join").then(
        () => "ok",
        (e: unknown) => String(e).split("\n")[0] ?? "",
      );
      await sleep(5000);
      const [a, o] = await Promise.all([stats(p1), stats(eye)]);
      const k = eye.agent as unknown as Keyed;
      const seen = o.worker?.taps ?? [];
      const enc = Object.keys(a.sent)[0]?.split(".")[1] ?? "";
      out({
        breakAt: n,
        join,
        closed: a.marks.fatal !== undefined,
        why: a.events.filter((e) => e.includes("e2ee")).slice(0, 1),
        framesSent: (a.worker?.taps ?? []).length,
        sfuFrames: seen.length,
        sfuFramesOpened: seen.length
          ? await openAll(k.mediaKey("p1", enc), k.device.epoch(k.group), seen)
          : {},
      });
      await b.close([eye, p1]);
    }
  } finally {
    await b.stop();
  }
}

/**
 * Медленная утечка без ожидания в 12 часов: звонок без входов и выходов, замер каждые 10 с, наклон
 * прямой по замерам переводится в рост за 12 часов. Прогрев в расчёт не входит.
 */
async function steady(): Promise<void> {
  const b = new Bench();
  await b.start();
  const warmup = Number(env("S2_WARMUP_MIN", "5")) * 60_000;
  const length = Number(env("S2_MINUTES", "20")) * 60_000;
  const ids = ["p1", "p2"];
  try {
    for (const mode of list("S2_MODES", "own,off") as Mode[]) {
      const cfg = b.config(b.room(), { mode, video: cam({ width: 640, height: 360, kbps: 450 }) });
      const base: Peer[] = [];
      for (const id of ids) {
        const p = await b.open("electron", id, cfg);
        base.push(p);
        await p.call("join");
      }
      await settled(base, true);
      await sleep(warmup);
      await Promise.all(base.map((p) => stats(p, true)));
      const t0 = Date.now();
      const seen = ids.map(() => [] as { h: number; mb: number; cpu: number }[]);
      while (Date.now() - t0 < length) {
        ids.forEach((id, i) => {
          const x = b.host.procs.find((q) => q.peer === id);
          if (x) seen[i]?.push({ h: (Date.now() - t0) / 3.6e6, mb: x.memoryMb, cpu: x.cpuSeconds });
        });
        await sleep(10_000);
      }
      const s = await Promise.all(base.map((p) => stats(p, true)));
      ids.forEach((peer, i) => {
        const v = seen[i] ?? [];
        const load = v.slice(1).map((x, j) => {
          const from = v[j] as (typeof v)[0];
          return { h: x.h, y: ((x.cpu - from.cpu) / ((x.h - from.h) * 3600)) * 100 };
        });
        const memory = v.map((x) => ({ h: x.h, y: x.mb }));
        out({
          mode,
          peer,
          minutes: length / 60_000,
          samples: v.length,
          memoryMb: trend(memory),
          cpuPercent: trend(load),
          memoryByMinuteMb: perMinute(memory),
          cpuByMinute: perMinute(load),
        });
      });
      out({
        mode,
        workerTracks: s.map((x) => x.worker?.tracks.length ?? 0),
        ringSlots: s.map((x) => x.worker?.slots ?? 0),
        ...breaks(s, ids),
      });
      await b.close(base);
    }
  } finally {
    await b.stop();
  }
}

type Sample = { h: number; y: number };
const round1 = (x: number): number => Math.round(x * 10) / 10;
/** Медиана первой и последней четверти и рост за 12 часов по прямой (наименьшие квадраты). */
function trend(v: Sample[]): Record<string, number | null> {
  const q = Math.floor(v.length / 4);
  const mh = sum(v.map((x) => x.h)) / v.length;
  const my = sum(v.map((x) => x.y)) / v.length;
  const slope =
    sum(v.map((x) => (x.h - mh) * (x.y - my))) / sum(v.map((x) => (x.h - mh) * (x.h - mh)));
  return {
    first: quant(
      v.slice(0, q).map((x) => x.y),
      0.5,
    ),
    last: quant(
      v.slice(-q).map((x) => x.y),
      0.5,
    ),
    perHour: round1(slope),
    per12h: round1(slope * 12),
  };
}
const perMinute = (v: Sample[]): number[] =>
  Array.from({ length: Math.ceil((v.at(-1)?.h ?? 0) * 60) }, (_, m) => {
    const y = v.filter((x) => Math.floor(x.h * 60) === m).map((x) => x.y);
    return round1(sum(y) / y.length);
  });

const scenarios: Record<string, () => Promise<void>> = {
  call,
  lag,
  overhead,
  leak,
  spoof,
  backup,
  quality,
  loss,
  enter,
  agents,
  jitter,
  soak,
  churn,
  steady,
  failsafe,
};

async function main(): Promise<void> {
  const f = scenarios[name];
  if (!f) throw new Error(`сценарии: ${Object.keys(scenarios).join(", ")}`);
  const started = new Date().toISOString();
  let error: unknown;
  await f().catch((e: unknown) => (error = e));
  if (error && rows.length === 0) {
    console.error(error); // прежний файл результатов остаётся
    process.exit(1);
  }
  const dir = join(APP_ROOT, "results");
  mkdirSync(dir, { recursive: true });
  const label = process.env.S2_OUT ?? name;
  writeFileSync(
    join(dir, `${label}.json`),
    `${JSON.stringify({ scenario: name, started, os: `${platform()} ${release()}`, cpu: cpus()[0]?.model, ...(error ? { error: String(error) } : {}), rows }, null, 1)}\n`,
  );
  if (error) console.error(error);
  process.exit(error ? 1 : 0);
}
void main();
