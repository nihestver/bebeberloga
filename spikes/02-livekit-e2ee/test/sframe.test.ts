// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeHeader,
  deriveFrameKey,
  encodeHeader,
  open,
  seal,
  SUITE_AES128,
  SUITE_AES256,
} from "../src/shared/sframe.ts";

const hex = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(s, "hex"));
const str = (b: Uint8Array): string => Buffer.from(b).toString("hex");

test("заголовок: векторы RFC 9605 C.1", () => {
  for (const [kid, ctr, header] of [
    [0, 0, "00"],
    [0, 1, "01"],
    [0, 0xff, "08ff"],
    [0, 0x100, "090100"],
    [0, 0x10000, "0a010000"],
    [0, 0xffffffff, "0bffffffff"],
    [0, 0x100000000, "0c0100000000"],
    [0x123, 0x4567, "9901234567"],
  ] as const) {
    assert.equal(str(encodeHeader(kid, ctr)), header);
    assert.deepEqual(decodeHeader(hex(header)), { kid, ctr, length: header.length / 2 });
  }
});

test("заголовок: обрезанный и слишком большой отвергаются", () => {
  for (const bad of ["", "08", "99012345", "8f", "0fffffffffffffffff"])
    assert.equal(decodeHeader(hex(bad)), null);
});

const meta = hex("4945544620534672616d65205747");
const pt = hex("64726166742d696574662d736672616d652d656e63");
const base = hex("000102030405060708090a0b0c0d0e0f");

test("шифрование: векторы RFC 9605 C.3", async () => {
  const k128 = await deriveFrameKey(base, 0x123, SUITE_AES128);
  assert.equal(str(k128.salt), "75234edefe07819026751816");
  const ct = await seal(k128, 0x123, 0x4567, meta, pt);
  assert.equal(
    str(ct),
    "9901234567b7412c2513a1b66dbb48841bbaf17f598751176ad847681a69c6d0b091c07018ce4adb34eb",
  );
  const head = decodeHeader(ct);
  assert.ok(head);
  assert.equal(str(await open(k128, head, meta, ct)), str(pt));

  const k256 = await deriveFrameKey(base, 0x123, SUITE_AES256);
  assert.equal(str(k256.salt), "84991c167b8cd23c93708ec7");
  assert.ok(
    str(await seal(k256, 0x123, 0x4567, meta, pt)).startsWith("990123456794f509d36e9beacb0e261d"),
  );
});

test("подмена любого байта или метаданных не проходит", async () => {
  const k = await deriveFrameKey(base, 3);
  const ct = await seal(k, 3, 9, meta, pt);
  for (let i = 2; i < ct.length; i++) {
    const bad = ct.slice();
    bad[i] = (bad[i] ?? 0) ^ 1;
    const head = decodeHeader(bad);
    assert.ok(head);
    await assert.rejects(open(k, head, meta, bad));
  }
  const head = decodeHeader(ct);
  assert.ok(head);
  await assert.rejects(open(k, head, pt, ct));
});
