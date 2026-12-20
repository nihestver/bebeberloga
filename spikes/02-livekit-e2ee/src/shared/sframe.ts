// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Формат кадра SFrame по RFC 9605: заголовок (§4.3), вывод ключа и nonce (§4.4), AES-GCM.
// Проверяется тестовыми векторами RFC (приложение C) — test/sframe.test.ts.

/** Номера шифронаборов RFC 9605 §4.5. */
export const SUITE_AES128 = 0x0004;
export const SUITE_AES256 = 0x0005;
export const TAG_LEN = 16;
/** Заголовок: байт конфигурации, до 8 байт KID, до 8 байт CTR. */
export const MAX_HEADER = 17;

export interface FrameKey {
  aes: CryptoKey;
  salt: Uint8Array<ArrayBuffer>;
}

export interface Header {
  kid: number;
  ctr: number;
  length: number;
}

const ascii = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function beBytes(value: number): number[] {
  const out: number[] = [];
  let v = value;
  do {
    out.unshift(v % 256);
    v = Math.floor(v / 256);
  } while (v > 0);
  return out;
}

/** Значения до 2^53: счётчика хватает с запасом, BigInt на каждый кадр не нужен. */
export function encodeHeader(kid: number, ctr: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(kid) || !Number.isSafeInteger(ctr) || kid < 0 || ctr < 0)
    throw new RangeError("KID и CTR — неотрицательные целые до 2^53");
  let config = 0;
  let kidBytes: number[] = [];
  let ctrBytes: number[] = [];
  if (kid < 8) config |= kid << 4;
  else {
    kidBytes = beBytes(kid);
    config |= 0x80 | ((kidBytes.length - 1) << 4);
  }
  if (ctr < 8) config |= ctr;
  else {
    ctrBytes = beBytes(ctr);
    config |= 0x08 | (ctrBytes.length - 1);
  }
  return Uint8Array.from([config, ...kidBytes, ...ctrBytes]);
}

/** null — данные короче заголовка или значение не помещается в 2^53 (кадр враждебный). */
export function decodeHeader(data: Uint8Array): Header | null {
  const config = data[0];
  if (config === undefined) return null;
  let at = 1;
  const read = (extended: boolean, low: number): number | null => {
    if (!extended) return low;
    let v = 0;
    for (let i = 0; i <= low; i++) {
      const b = data[at++];
      if (b === undefined) return null;
      v = v * 256 + b;
    }
    return Number.isSafeInteger(v) ? v : null;
  };
  const kid = read((config & 0x80) !== 0, (config >> 4) & 7);
  if (kid === null) return null;
  const ctr = read((config & 0x08) !== 0, config & 7);
  if (ctr === null) return null;
  return { kid, ctr, length: at };
}

function be64(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

/** Ключ и соль кадра из базового ключа (§4.4.2). Базовый ключ — `media_key` из `CRYPTO.md` §5.2. */
export async function deriveFrameKey(
  baseKey: Uint8Array<ArrayBuffer>,
  kid: number,
  suite = SUITE_AES128,
): Promise<FrameKey> {
  const hash = suite === SUITE_AES128 ? "SHA-256" : "SHA-512";
  const keyLen = suite === SUITE_AES128 ? 16 : 32;
  const ikm = await crypto.subtle.importKey("raw", baseKey, "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
  const suiteBytes = Uint8Array.from([suite >> 8, suite & 0xff]);
  const params = (label: string): HkdfParams => ({
    name: "HKDF",
    hash,
    salt: new Uint8Array(0),
    info: concat(ascii(label), be64(kid), suiteBytes),
  });
  const aes = await crypto.subtle.deriveKey(
    params("SFrame 1.0 Secret key "),
    ikm,
    { name: "AES-GCM", length: keyLen * 8 },
    false,
    ["encrypt", "decrypt"],
  );
  const salt = await crypto.subtle.deriveBits(params("SFrame 1.0 Secret salt "), ikm, 96);
  return { aes, salt: new Uint8Array(salt) };
}

function nonce(key: FrameKey, ctr: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12);
  out.set(be64(ctr), 4);
  for (let i = 0; i < 12; i++) out[i] = (out[i] ?? 0) ^ (key.salt[i] ?? 0);
  return out;
}

/** Заголовок ‖ шифртекст ‖ тег. `metadata` аутентифицируется, но не шифруется. */
export async function seal(
  key: FrameKey,
  kid: number,
  ctr: number,
  metadata: Uint8Array,
  plaintext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const header = encodeHeader(kid, ctr);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce(key, ctr), additionalData: concat(header, metadata) },
    key.aes,
    plaintext,
  );
  return concat(header, new Uint8Array(ct));
}

/** Бросает исключение, если тег не сошёлся. */
export async function open(
  key: FrameKey,
  header: Header,
  metadata: Uint8Array,
  sealed: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const pt = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: nonce(key, header.ctr),
      additionalData: concat(sealed.subarray(0, header.length), metadata),
    },
    key.aes,
    sealed.subarray(header.length),
  );
  return new Uint8Array(pt);
}
