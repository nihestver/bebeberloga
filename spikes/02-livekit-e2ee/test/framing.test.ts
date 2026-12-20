// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import { test } from "node:test";
import {
  codecFromMime,
  escapeNal,
  layoutOf,
  openHead,
  unescapeNal,
} from "../src/shared/framing.ts";

const u8 = (...b: number[]): Uint8Array<ArrayBuffer> => Uint8Array.from(b);

test("кодек из MIME; AV1 и мусор не поддерживаются", () => {
  assert.equal(codecFromMime("video/H264"), "h264");
  assert.equal(codecFromMime("audio/red"), "red");
  assert.equal(codecFromMime("video/AV1"), null);
  assert.equal(codecFromMime(undefined), null);
});

test("H.264: открыто всё до заголовка первого слайса", () => {
  const f = u8(0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 1, 0x65, 0xb8, 4, 5, 6);
  assert.deepEqual(layoutOf("h264", true, f), { clear: 18, annexB: true });
  assert.deepEqual(
    [...openHead("h264", f.subarray(0, 18))],
    [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 0xb8, 4],
  );
  assert.equal(layoutOf("h264", false, u8(0, 0, 1, 0x67, 1)), null);
  assert.equal(layoutOf("h264", false, u8(0, 0, 1, 0x41)), null);
  assert.equal(layoutOf("h264", false, u8()), null);
});

test("H.265: два байта заголовка NAL", () => {
  const f = u8(0, 0, 0, 1, 0x40, 1, 9, 0, 0, 0, 1, 0x26, 1, 7, 8, 9);
  assert.deepEqual(layoutOf("h265", true, f), { clear: 15, annexB: true });
});

test("VP8: короткий кадр отвергается", () => {
  assert.equal(layoutOf("vp8", true, u8(1, 2, 3)), null);
  assert.deepEqual(layoutOf("vp8", false, u8(1, 2, 3)), { clear: 3, annexB: false });
});

test("экранирование обратимо и не даёт стартовых кодов", () => {
  for (let n = 0; n < 4000; n++) {
    const head = u8(0x65, n % 3 ? 0 : 7, n % 2 ? 0 : 9);
    const data = new Uint8Array(n % 97);
    randomFillSync(data);
    for (let i = 0; i < data.length; i++) data[i] = (data[i] ?? 0) % 5; // много нулей и троек
    const esc = escapeNal(head, data);
    const all = [...head, ...esc];
    for (let i = 0; i + 2 < all.length; i++)
      assert.ok(!(all[i] === 0 && all[i + 1] === 0 && (all[i + 2] ?? 9) < 3), `код на ${i}`);
    assert.notEqual(all.at(-1), 0);
    assert.deepEqual(unescapeNal(head, esc), data);
    assert.deepEqual(unescapeNal(head, Uint8Array.from([...esc, 0, 0])), data);
  }
  assert.equal(unescapeNal(u8(1), u8(0, 0)), null);
  assert.equal(unescapeNal(u8(1), u8()), null);
});

test("SEI и неизвестные NAL до слайса не отправляются, параметры остаются", () => {
  const sei = [0, 0, 0, 1, 0x06, 5, 42, 42, 42];
  const sps = [0, 0, 0, 1, 0x67, 1, 2];
  const h264 = u8(...sps, ...sei, 0, 0, 1, 0x65, 0, 0);
  assert.deepEqual([...openHead("h264", h264)], [...sps, 0, 0, 0, 1, 0x65, 0, 0]);
  const vps = [0, 0, 0, 1, 0x40, 1, 9];
  const h265 = u8(...vps, 0, 0, 0, 1, 0x4e, 1, 42, 0, 0, 0, 1, 0x26, 1, 7, 8);
  assert.deepEqual([...openHead("h265", h265)], [...vps, 0, 0, 0, 1, 0x26, 1, 7, 8]);
});
