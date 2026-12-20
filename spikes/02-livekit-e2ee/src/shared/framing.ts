// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Какие байты кадра остаются открытыми и как шифртекст укладывается в битовый поток кодека.
// Открыто только то, без чего кадр не разберут пакетизатор WebRTC и SFU:
//   Opus, RED, VP9 — ничего (SFU читает дескриптор VP9 из RTP, он вне кадра);
//   VP8 — заголовок кадра: 10 байт у ключевого, 3 у остальных (RFC 6386 §9.1);
//   H.264, H.265 — наборы параметров и разделитель кадров до первого слайса, его заголовок NAL и
//   2 байта заголовка слайса (номер PPS нужен депакетизатору). SEI и остальное до первого слайса
//   удаляется: там могут быть произвольные данные кодировщика.
// Открытые байты входят в AAD: подменить их незаметно нельзя.

export type Codec = "opus" | "red" | "vp8" | "vp9" | "h264" | "h265";
/** Вид данных входит в AAD: сервер не может выдать RED за Opus или трек одного кодека за другой. */
export const CODEC_ID: Record<Codec, number> = {
  opus: 1,
  red: 2,
  vp8: 3,
  vp9: 4,
  h264: 5,
  h265: 6,
};

export interface Layout {
  /** Сколько байт от начала кадра открыто. */
  clear: number;
  /** Нужна ли защита от ложных стартовых кодов (Annex B). */
  annexB: boolean;
}

export function codecFromMime(mime: string | undefined): Codec | null {
  const name = mime?.toLowerCase().split("/")[1]?.split(";")[0]?.trim();
  switch (name) {
    case "opus":
    case "red":
    case "vp8":
    case "vp9":
    case "h264":
    case "h265":
      return name;
    default:
      return null; // AV1: пакетизатор разбирает OBU, кадр целиком шифровать нельзя
  }
}

/** Позиция первого байта NAL после стартового кода, начиная с `from`; -1 — нет. */
function nextNal(data: Uint8Array, from: number): number {
  for (let i = from; i + 3 < data.length; i++)
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) return i + 3;
  return -1;
}

/** null — кадр не удалось разобрать: такой кадр не отправляется и не показывается. */
export function layoutOf(codec: Codec, key: boolean, data: Uint8Array): Layout | null {
  switch (codec) {
    case "opus":
    case "red":
    case "vp9":
      return { clear: 0, annexB: false };
    case "vp8":
      return data.length < (key ? 10 : 3) ? null : { clear: key ? 10 : 3, annexB: false };
    case "h264":
    case "h265":
      for (let at = nextNal(data, 0); at !== -1; at = nextNal(data, at)) {
        const b = data[at] ?? 0;
        const type = nalType(codec, b);
        const slice = codec === "h264" ? type >= 1 && type <= 5 : type < 32;
        if (!slice) continue;
        const clear = at + (codec === "h264" ? 1 : 2) + 2;
        return clear > data.length ? null : { clear, annexB: true };
      }
      return null;
  }
}

const nalType = (codec: Codec, b: number): number =>
  codec === "h264" ? b & 0x1f : (b >> 1) & 0x3f;
/** Что вправе идти открытым до слайса: SPS, PPS, AUD; у H.265 ещё VPS. */
const OPEN_NAL: Partial<Record<Codec, number[]>> = { h264: [7, 8, 9], h265: [32, 33, 34, 35] };

/**
 * Открытая часть H.264 или H.265 для отправки: только разрешённые NAL и начало первого слайса.
 * Стартовые коды — всегда 4-байтные: так их восстанавливает депакетизатор.
 */
export function openHead(codec: Codec, head: Uint8Array): Uint8Array<ArrayBuffer> {
  const starts: number[] = [];
  for (let at = nextNal(head, 0); at !== -1; at = nextNal(head, at)) starts.push(at);
  const out: number[] = [];
  starts.forEach((from, i) => {
    const next = starts[i + 1];
    if (next !== undefined && !OPEN_NAL[codec]?.includes(nalType(codec, head[from] ?? 0))) return;
    let to = next === undefined ? head.length : next - 3;
    // нули перед стартовым кодом — его часть или заполнение, NAL нулём не кончается
    if (next !== undefined) while (to > from && head[to - 1] === 0) to--;
    out.push(0, 0, 0, 1, ...head.subarray(from, to));
  });
  return Uint8Array.from(out);
}

function trailingZeros(head: Uint8Array): number {
  let n = 0;
  while (n < 2 && head[head.length - 1 - n] === 0) n++;
  return n;
}

/** Байт-терминатор: NAL не может кончаться нулём, иначе хвост шифртекста обрежут. */
const END = 0x80;

/** Экранирование: внутри NAL не появятся 00 00 00…03. `head` — открытая часть перед данными. */
export function escapeNal(head: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> {
  let zeros = trailingZeros(head);
  let extra = 1;
  let z = zeros;
  for (const b of data) {
    if (z >= 2 && b <= 3) {
      extra++;
      z = 0;
    }
    z = b === 0 ? z + 1 : 0;
  }
  const out = new Uint8Array(data.length + extra);
  let at = 0;
  for (const b of data) {
    if (zeros >= 2 && b <= 3) {
      out[at++] = 3;
      zeros = 0;
    }
    out[at++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  out[at] = END;
  return out;
}

export function unescapeNal(head: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> | null {
  let end = data.length - 1;
  while (end >= 0 && data[end] === 0) end--;
  if (end < 0 || data[end] !== END) return null;
  const out = new Uint8Array(end);
  let zeros = trailingZeros(head);
  let at = 0;
  for (let i = 0; i < end; i++) {
    const b = data[i] ?? 0;
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[at++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.slice(0, at);
}
