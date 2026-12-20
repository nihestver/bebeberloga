// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Синтетические источники и измерители. Источники детерминированы: тон без пауз (любая
// тишина у получателя — разрыв) и полоса с меткой времени в кадре (strip.ts из спайка S3).

import { decodeBits, encodeBits, latencyMs, STRIP_CELLS, STRIP_HEIGHT } from "../shared/strip.ts";

export const epochNow = (): number => performance.timeOrigin + performance.now();

let ctx: AudioContext | undefined;
export async function audioContext(): Promise<AudioContext> {
  if (ctx) return ctx;
  ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
  const code = `registerProcessor("gap", class extends AudioWorkletProcessor {
    constructor() { super(); this.quiet = 0; this.heard = false; this.win = [0,0,0,0]; this.i = 0; this.stopped = false; this.port.onmessage = () => { this.stopped = true; this.port.close(); }; }
    process(inputs) {
      const ch = inputs[0][0]; let e = 0;
      if (ch) for (let k = 0; k < ch.length; k++) e += ch[k] * ch[k];
      this.win[this.i++ & 3] = e;
      const rms = Math.sqrt((this.win[0]+this.win[1]+this.win[2]+this.win[3]) / 512);
      if (rms > 0.01) {
        if (!this.heard) { this.heard = true; this.port.postMessage({ first: true }); }
        else if (this.quiet >= 4) this.port.postMessage({ gap: this.quiet * 128 / 48 });
        this.quiet = 0;
      } else this.quiet++;
      return !this.stopped;
    }
  });`;
  await ctx.audioWorklet.addModule(
    URL.createObjectURL(new Blob([code], { type: "text/javascript" })),
  );
  await ctx.resume();
  return ctx;
}

export async function toneTrack(hz: number, speech: boolean): Promise<MediaStreamTrack> {
  const ac = await audioContext();
  const dest = new MediaStreamAudioDestinationNode(ac, { channelCount: 1 });
  const gain = new GainNode(ac, { gain: 0.25 });
  for (const [mult, g] of [
    [1, 0.6],
    [2, 0.3],
    [3, 0.1],
  ] as const) {
    const osc = new OscillatorNode(ac, { frequency: hz * mult });
    osc.connect(new GainNode(ac, { gain: g })).connect(gain);
    osc.start();
  }
  if (speech) {
    // 1 с звука, 1 с тишины
    const buffer = new AudioBuffer({ length: 2 * ac.sampleRate, sampleRate: ac.sampleRate });
    buffer.getChannelData(0).fill(0.25, 0, ac.sampleRate); // вторая секунда — точный ноль
    const gate = new AudioBufferSourceNode(ac, { buffer, loop: true });
    gain.gain.value = 0;
    gate.connect(gain.gain);
    gate.start();
  }
  gain.connect(dest);
  const track = dest.stream.getAudioTracks()[0];
  if (!track) throw new Error("нет звуковой дорожки");
  return track;
}

export interface AudioProbe {
  first: number | null;
  gaps: { at: number; ms: number }[];
  stop(): void;
}
export async function probeAudio(track: MediaStreamTrack): Promise<AudioProbe> {
  const ac = await audioContext();
  const src = new MediaStreamAudioSourceNode(ac, { mediaStream: new MediaStream([track]) });
  const node = new AudioWorkletNode(ac, "gap", { numberOfOutputs: 0 });
  const p: AudioProbe = {
    first: null,
    gaps: [],
    stop: () => {
      src.disconnect();
      // иначе process() вызывается и после отключения, и нагрузка растёт с каждым гостем
      node.port.postMessage("stop");
    },
  };
  node.port.onmessage = (e: MessageEvent<{ first?: true; gap?: number }>): void => {
    if (e.data.first) p.first = epochNow();
    else if (e.data.gap) p.gaps.push({ at: epochNow(), ms: Math.round(e.data.gap * 10) / 10 });
  };
  src.connect(node);
  return p;
}

export function clockTrack(w: number, h: number, fps: number): MediaStreamTrack {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext("2d", { alpha: false }) as CanvasRenderingContext2D;
  const track = canvas.captureStream(0).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  const strip = Math.round(h * STRIP_HEIGHT);
  let n = 0;
  setInterval(() => {
    n++;
    g.fillStyle = "#123";
    g.fillRect(0, strip, w, h - strip);
    for (let i = 0; i < 24; i++) {
      g.fillStyle = `hsl(${i * 37} 60% 50%)`;
      const x = (Math.sin(n / 40 + i) + 1) / 2;
      const y = (Math.cos(n / 55 + i * 1.7) + 1) / 2;
      g.fillRect(x * w * 0.9, strip + y * (h - strip) * 0.85, w * 0.09, h * 0.1);
    }
    const bits = encodeBits(Math.round(epochNow()), n & 0xffff);
    const cell = w / STRIP_CELLS;
    bits.forEach((b, i) => {
      g.fillStyle = b ? "#fff" : "#000";
      g.fillRect(Math.floor(i * cell), 0, Math.ceil(cell), strip);
    });
    track.requestFrame();
  }, 1000 / fps);
  return track;
}

export interface VideoProbe {
  first: number | null;
  frames: number;
  /** Промежутки между показанными кадрами длиннее 150 мс. */
  stalls: { at: number; ms: number }[];
  lat: number[];
  sizes: Record<string, number>;
  stop(): void;
}
export function probeVideo(video: HTMLVideoElement): VideoProbe {
  let live = true;
  let last = 0;
  const cnv = new OffscreenCanvas(STRIP_CELLS * 4, 4);
  const g = cnv.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  const p: VideoProbe = {
    first: null,
    frames: 0,
    stalls: [],
    lat: [],
    sizes: {},
    stop: () => (live = false),
  };
  const on = (_: number, m: VideoFrameCallbackMetadata): void => {
    if (!live) return;
    const t = epochNow();
    p.first ??= t;
    p.frames++;
    if (last && t - last > 150) p.stalls.push({ at: t, ms: Math.round(t - last) });
    last = t;
    const size = `${m.width}x${m.height}`;
    p.sizes[size] = (p.sizes[size] ?? 0) + 1;
    g.drawImage(
      video,
      0,
      video.videoHeight * 0.05,
      video.videoWidth,
      video.videoHeight * 0.1,
      0,
      0,
      cnv.width,
      4,
    );
    const d = g.getImageData(0, 1, cnv.width, 1).data;
    const got = decodeBits((i) => ((d[(i * 4 + 2) * 4] ?? 0) > 128 ? 1 : 0));
    if (got && p.lat.length < 20000)
      p.lat.push(latencyMs(performance.timeOrigin + m.expectedDisplayTime, got.ms));
    video.requestVideoFrameCallback(on);
  };
  video.requestVideoFrameCallback(on);
  return p;
}
