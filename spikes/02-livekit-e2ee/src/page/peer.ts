// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Окно участника: комната LiveKit, E2EE в одном из вариантов, измерители. Командует хост (WebSocket).

import {
  ConnectionQuality,
  Room,
  RoomEvent,
  Track,
  VideoQuality,
  type LocalTrackPublication,
  type RemoteTrackPublication,
} from "livekit-client";
import type { KeyEvent } from "../node/agent";
import type { PeerConfig } from "../shared/config.ts";
import { encryptorOf, LkE2ee, OwnE2ee, trackName, type E2ee } from "./e2ee.ts";
import {
  audioContext,
  clockTrack,
  epochNow,
  probeAudio,
  probeVideo,
  toneTrack,
  type AudioProbe,
  type VideoProbe,
} from "./media.ts";

const self = new URLSearchParams(location.search).get("id") ?? "p0";
const hud = document.getElementById("hud") as HTMLElement;
const grid = document.getElementById("grid") as HTMLElement;
const ws = new WebSocket(`ws://${location.host}/peer?id=${encodeURIComponent(self)}`);
const toHost = (m: unknown): void => ws.send(JSON.stringify(m));

// `CRYPTO.md` §5.2: у своего шифратора id создаёт worker; здесь — для вариантов без него
let encryptor = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
  b.toString(16).padStart(2, "0"),
).join("");

// этапы соединения: ICE и DTLS отдельно по каждому RTCPeerConnection
const NativePc = window.RTCPeerConnection;
const connections: RTCPeerConnection[] = [];
/** Вызывается для каждого transceiver-а сразу при создании. */
let cover: ((t: RTCRtpTransceiver) => void) | undefined;
/** Свой worker на RTCRtpScriptTransform не опирается на нестандартный флаг encodedInsertableStreams. */
const withoutFlag = (c?: RTCConfiguration): RTCConfiguration | undefined =>
  cfg.mode === "own" && cfg.transform === "script" && !cfg.legacyFlag
    ? ({ ...c, encodedInsertableStreams: false } as RTCConfiguration)
    : c;
window.RTCPeerConnection = class extends NativePc {
  constructor(c?: RTCConfiguration) {
    super(withoutFlag(c));
    const n = connections.push(this);
    this.addEventListener("track", (e) => cover?.(e.transceiver));
    this.addEventListener("iceconnectionstatechange", () =>
      mark(`ice-${this.iceConnectionState}-${n}`),
    );
    this.addEventListener("connectionstatechange", () => mark(`pc-${this.connectionState}-${n}`));
  }
  override setConfiguration(c?: RTCConfiguration): void {
    super.setConfiguration(withoutFlag(c));
  }
  override addTransceiver(
    track: MediaStreamTrack | string,
    init?: RTCRtpTransceiverInit,
  ): RTCRtpTransceiver {
    const t = super.addTransceiver(track, init);
    if (cfg.stripAudioLevel) dropAudioLevel(t);
    cover?.(t);
    return t;
  }
  override addTrack(track: MediaStreamTrack, ...streams: MediaStream[]): RTCRtpSender {
    const s = super.addTrack(track, ...streams);
    for (const t of this.getTransceivers()) {
      if (cfg.stripAudioLevel && t.sender === s) dropAudioLevel(t);
      cover?.(t);
    }
    return s;
  }
};

let cfg: PeerConfig;
let room: Room | undefined;
let e2ee: E2ee | undefined;
let mic: MediaStreamTrack | undefined;
let cam: MediaStreamTrack | undefined;
let gotToken: ((t: string) => void) | undefined;
const marks: Record<string, number> = {};
const mark = (name: string): void => void (marks[name] ??= epochNow());
const audio = new Map<string, AudioProbe>();
const video = new Map<string, { probe: VideoProbe; el: HTMLVideoElement }>();
const events: string[] = [];
let speakers = 0;
// спрятанное сглаживание NetEq: накопленные счётчики на момент прошлого сброса
const conceal = new Map<string, { ms: number; n: number }>();
const note = (s: string): void => {
  if (events.length < 400) events.push(`${Math.round(epochNow())} ${s}`);
};

async function prepare(c: PeerConfig): Promise<void> {
  cfg = c;
  await audioContext();
  // фальшивое устройство Chromium: без права на захват окно не показывает имя кодировщика
  await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => note("нет захвата"));
  mic = c.audio
    ? await toneTrack(220 + 35 * Number(self.replace(/\D/g, "") || 0), c.speech)
    : undefined;
  if (c.video) cam = clockTrack(c.video.width, c.video.height, c.video.fps);
  if (c.mode === "own") {
    const own = new OwnE2ee(self, c);
    encryptor = await own.encryptor;
    cover = (t) => own.cover(t);
    own.onFatal = (reason) => {
      note(`e2ee: ${reason}`);
      mark("fatal");
      for (const pc of connections) pc.close();
      void room?.disconnect();
    };
    e2ee = own;
  } else if (c.mode === "lk") e2ee = new LkE2ee(self, c);
  room = new Room({
    adaptiveStream: c.adaptive,
    dynacast: c.dynacast,
    singlePeerConnection: c.singlePc,
    ...e2ee?.options,
  });
  if (e2ee && !(c.mode === "own" && c.undeclared)) await room.setE2EEEnabled(true);
  listen(room);
}

interface Extension {
  uri: string;
  direction: string;
}
type WithExtensions = RTCRtpTransceiver & {
  getHeaderExtensionsToNegotiate(): Extension[];
  setHeaderExtensionsToNegotiate(e: Extension[]): void;
  getNegotiatedHeaderExtensions(): Extension[];
};
const isLevel = (x: Extension): boolean => x.uri.endsWith("ssrc-audio-level");

/** Расширение ssrc-audio-level (RFC 6464) открыто для SFU: убирается до переговоров. Нет API — ошибка. */
function dropAudioLevel(t: RTCRtpTransceiver): void {
  const ext = t as WithExtensions;
  ext.setHeaderExtensionsToNegotiate(
    ext
      .getHeaderExtensionsToNegotiate()
      .map((x) => (isLevel(x) ? { ...x, direction: "stopped" } : x)),
  );
}
/** Согласована ли отправка громкости хотя бы в одном transceiver-е. */
const levelNegotiated = (): boolean =>
  connections
    .flatMap((pc) => pc.getTransceivers())
    .filter((t) => t.currentDirection?.startsWith("send"))
    .some((t) =>
      (t as WithExtensions)
        .getNegotiatedHeaderExtensions()
        .some((x) => isLevel(x) && x.direction !== "stopped"),
    );

function listen(r: Room): void {
  r.on(RoomEvent.SignalConnected, () => mark("signal"))
    .on(RoomEvent.Connected, () => mark("connected"))
    .on(RoomEvent.TrackPublished, (pub, p) => watch(p.identity, pub))
    .on(RoomEvent.ParticipantConnected, (p) =>
      p.trackPublications.forEach((x) => watch(p.identity, x)),
    )
    .on(RoomEvent.EncryptionError, (e) => note(`encryptionError ${e.message}`))
    .on(RoomEvent.Reconnecting, () => note("reconnecting"))
    .on(RoomEvent.Disconnected, (why) => note(`disconnected ${why ?? ""}`))
    .on(RoomEvent.ConnectionQualityChanged, (q, p) => {
      if (q === ConnectionQuality.Lost) note(`lost ${p.identity}`);
    })
    .on(RoomEvent.ActiveSpeakersChanged, (list) => {
      speakers = Math.max(
        speakers,
        ...list.filter((p) => p.identity !== self).map((p) => p.audioLevel),
      );
    })
    .on(RoomEvent.TrackSubscribed, (track, pub, p) => {
      watch(p.identity, pub);
      const id = `${p.identity}:${pub.trackName}`;
      if (cfg.observe) return;
      const el = track.attach();
      if (track.kind === Track.Kind.Audio) {
        // элемент нужен, чтобы Chromium тянул дорожку; громкость 0 — стенд не звучит
        el.volume = 0;
        void probeAudio(track.mediaStreamTrack).then((probe) => audio.set(id, probe));
      } else {
        grid.append(el);
        video.set(id, { probe: probeVideo(el as HTMLVideoElement), el: el as HTMLVideoElement });
      }
    })
    .on(RoomEvent.TrackUnsubscribed, (track, pub, p) => {
      const id = `${p.identity}:${pub.trackName}`;
      track.detach().forEach((el) => el.remove());
      audio.get(id)?.stop();
      audio.delete(id);
      video.get(id)?.probe.stop();
      video.delete(id);
    });
}

const watched = new Set<string>();
function watch(identity: string, pub: RemoteTrackPublication): void {
  const enc = encryptorOf(pub.trackName);
  if (!enc || watched.has(`${identity}/${enc}`)) return;
  watched.add(`${identity}/${enc}`);
  toHost({ t: "watch", device: identity, encryptor: enc });
}

async function join(): Promise<void> {
  const r = room;
  if (!r) throw new Error("сначала prepare");
  mark("click");
  const token = new Promise<string>((done) => (gotToken = done));
  toHost({ t: "join", encryptor });
  const jwt = await token;
  mark("token");
  await r.connect(cfg.sfuUrl, jwt, {
    autoSubscribe: true,
    rtcConfig: {
      ...(cfg.relayOnly ? { iceTransportPolicy: "relay" } : {}),
      // список задан всегда: без него LiveKit присылает клиенту чужие STUN-серверы (ADR-0030)
      iceServers: cfg.iceServers ?? [],
    },
  });
  r.remoteParticipants.forEach((p) => p.trackPublications.forEach((x) => watch(p.identity, x)));
  const jobs: Promise<LocalTrackPublication>[] = [];
  // публикация не ждёт Welcome: без ключа шифратор кадры отбрасывает, а не отправляет открытыми
  if (mic)
    jobs.push(
      r.localParticipant.publishTrack(mic, {
        name: trackName("mic", encryptor),
        source: Track.Source.Microphone,
        dtx: cfg.dtx,
        red: cfg.red,
      }),
    );
  if (cam && cfg.video) {
    const v = cfg.video;
    jobs.push(
      r.localParticipant.publishTrack(cam, {
        name: trackName("cam", encryptor),
        source: Track.Source.Camera,
        videoCodec: v.codec,
        simulcast: v.simulcast,
        backupCodec: cfg.backupCodec ? { codec: "vp8" } : false,
        videoEncoding: { maxBitrate: v.kbps * 1000, maxFramerate: v.fps },
        ...(v.svc ? { scalabilityMode: v.svc as "L3T3_KEY" } : {}),
      }),
    );
  }
  await Promise.all(jobs);
  if (cfg.stripAudioLevel && levelNegotiated()) throw new Error("громкость ушла бы серверу");
  mark("published");
}

async function leave(): Promise<void> {
  toHost({ t: "leave" });
  await room?.disconnect(true);
  e2ee?.dispose();
}

type Stat = Record<string, unknown>;
/** Все исходящие потоки по статистике WebRTC — и те, о которых livekit-client не сообщает. */
async function senders(): Promise<{ kind: unknown; codec: string; packetsSent: number }[]> {
  const out = [];
  for (const pc of connections) {
    if (pc.connectionState === "closed") continue;
    const all = new Map<string, Stat>();
    (await pc.getStats()).forEach((s: Stat) => all.set(String(s.id), s));
    for (const s of all.values())
      if (s.type === "outbound-rtp")
        out.push({
          kind: s.kind,
          codec: String(all.get(String(s.codecId))?.mimeType ?? ""),
          packetsSent: Number(s.packetsSent ?? 0),
        });
  }
  return out;
}
function pick(report: RTCStatsReport | undefined, types: string[]): Stat[] {
  const out: Stat[] = [];
  report?.forEach((s: Stat) => {
    if (types.includes(String(s.type))) out.push({ ...s });
  });
  return out;
}

async function stats(reset: boolean): Promise<unknown> {
  const r = room;
  const recv: Record<string, Stat[]> = {};
  const sent: Record<string, Stat[]> = {};
  for (const p of r?.remoteParticipants.values() ?? [])
    for (const pub of p.trackPublications.values())
      if (pub.track)
        recv[`${p.identity}:${pub.trackName}`] = pick(await pub.track.getRTCStatsReport(), [
          "inbound-rtp",
          "codec",
        ]);
  for (const pub of r?.localParticipant.trackPublications.values() ?? [])
    if (pub.track)
      sent[pub.trackName] = pick(await pub.track.getRTCStatsReport(), [
        "outbound-rtp",
        "codec",
        "remote-inbound-rtp",
      ]);
  const pcs = (r?.engine.pcManager ?? undefined) as
    | {
        publisher: { getStats(): Promise<RTCStatsReport> };
        subscriber?: { getStats(): Promise<RTCStatsReport> };
      }
    | undefined;
  const path: Stat[] = [];
  for (const pc of [pcs?.publisher, pcs?.subscriber]) {
    const all = pick(await pc?.getStats(), [
      "transport",
      "candidate-pair",
      "local-candidate",
      "remote-candidate",
    ]);
    const chosen = all.find((s) => s.type === "transport")?.selectedCandidatePairId;
    const pair = all.find((s) => s.id === chosen);
    if (pair)
      path.push({
        rtt: pair.currentRoundTripTime,
        local: all.find((s) => s.id === pair.localCandidateId),
        remote: all.find((s) => s.id === pair.remoteCandidateId),
      });
  }
  const hidden = (k: string): { ms: number; n: number } => {
    const s = recv[k]?.find((x) => x.type === "inbound-rtp") as Record<string, number> | undefined;
    return {
      ms: ((s?.concealedSamples ?? 0) - (s?.silentConcealedSamples ?? 0)) / 48,
      n: s?.concealmentEvents ?? 0,
    };
  };
  const out = {
    at: epochNow(),
    marks: { ...marks },
    audio: Object.fromEntries(
      [...audio].map(([k, p]) => {
        const [h, was] = [hidden(k), conceal.get(k) ?? { ms: 0, n: 0 }];
        return [
          k,
          {
            first: p.first,
            gaps: p.gaps.slice(),
            concealedMs: Math.round(h.ms - was.ms),
            concealments: h.n - was.n,
          },
        ];
      }),
    ),
    video: Object.fromEntries(
      [...video].map(([k, { probe: p }]) => [
        k,
        {
          first: p.first,
          frames: p.frames,
          stalls: p.stalls.slice(),
          lat: p.lat.slice(),
          sizes: { ...p.sizes },
        },
      ]),
    ),
    recv,
    sent,
    path,
    speakers,
    senders: await senders(),
    levelNegotiated: levelNegotiated(),
    events: [...events, ...(e2ee instanceof OwnE2ee ? e2ee.errors : [])],
    worker: await e2ee?.report(reset),
  };
  if (reset) {
    for (const k of audio.keys()) conceal.set(k, hidden(k));
    for (const p of audio.values()) p.gaps = [];
    for (const { probe: p } of video.values()) {
      p.frames = 0;
      p.stalls = [];
      p.lat = [];
      p.sizes = {};
    }
    speakers = 0;
  }
  return out;
}

/** Видимый размер плитки: adaptive stream выбирает слой по нему. */
function show(big: boolean): void {
  for (const { el } of video.values()) el.classList.toggle("big", big);
}
function quality(q: "low" | "medium" | "high"): void {
  const v = { low: VideoQuality.LOW, medium: VideoQuality.MEDIUM, high: VideoQuality.HIGH }[q];
  room?.remoteParticipants.forEach((p) =>
    p.videoTrackPublications.forEach((pub) => pub.setVideoQuality(v)),
  );
}
function subscribeVideo(on: boolean): void {
  room?.remoteParticipants.forEach((p) =>
    p.videoTrackPublications.forEach((pub) => pub.setSubscribed(on)),
  );
}

const methods: Record<string, (arg: never) => unknown> = {
  prepare,
  join,
  leave,
  stats,
  show,
  quality,
  subscribeVideo,
};

ws.onmessage = (e: MessageEvent<string>): void => {
  const m = JSON.parse(e.data) as
    { t: "call"; n: number; method: string; arg: unknown } | { t: "keys"; e: KeyEvent };
  if (m.t === "keys") {
    if (m.e.t === "ack") gotToken?.(m.e.token);
    else {
      if (m.e.t === "epoch") mark("firstKey");
      if (m.e.t === "pause") note(`pause ${m.e.on}`);
      e2ee?.onKeys(m.e);
      // удалён из группы: ключей больше нет, соединение с SFU не нужно
      if (m.e.t === "end") void room?.disconnect();
    }
    return;
  }
  const f = methods[m.method];
  Promise.resolve()
    .then(() => {
      if (!f) throw new Error(`нет метода ${m.method}`);
      return f(m.arg as never);
    })
    .then(
      (value) => toHost({ t: "result", n: m.n, value }),
      (err: unknown) =>
        toHost({ t: "result", n: m.n, error: String(err instanceof Error ? err.stack : err) }),
    );
};
ws.onopen = (): void => toHost({ t: "ready" });
setInterval(() => {
  hud.textContent = `${self} ${cfg?.mode ?? ""} участников ${1 + (room?.remoteParticipants.size ?? 0)} треков ${audio.size}+${video.size}`;
}, 500);
