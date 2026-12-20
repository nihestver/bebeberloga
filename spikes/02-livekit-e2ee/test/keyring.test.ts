// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
import assert from "node:assert/strict";
import { test } from "node:test";
import { ReceiveRing, SendKeys, TIMING } from "../src/shared/keyring.ts";
import { ReplayWindow } from "../src/shared/replay.ts";

test("получатель: новый ключ сразу, старый ещё 2 с, впереди — удержание", () => {
  const r = new ReceiveRing<string>(TIMING);
  assert.equal(r.lookup(3, "a", 0).kind, "hold"); // до Welcome
  r.advance(5, false, 0);
  assert.equal(r.lookup(5, "a", 0).kind, "hold"); // ключ шифратора ещё не выведен
  r.set(5, "a", "k5");
  assert.deepEqual(r.lookup(5, "a", 0), { kind: "key", key: "k5" });
  assert.equal(r.lookup(6, "a", 0).kind, "hold");
  assert.equal(r.lookup(4, "a", 0).kind, "drop"); // позади
  r.advance(6, false, 1000);
  r.set(6, "a", "k6");
  assert.equal(r.lookup(5, "a", 2999).kind, "key");
  assert.equal(r.lookup(5, "a", 3000).kind, "drop");
});

test("получатель: после Remove старый ключ живёт 500 мс, и прежние эпохи тоже", () => {
  const r = new ReceiveRing<string>(TIMING);
  r.advance(1, false, 0);
  r.set(1, "a", "k1");
  r.advance(2, false, 100);
  r.set(2, "a", "k2");
  r.advance(3, true, 200);
  assert.equal(r.lookup(1, "a", 699).kind, "key");
  assert.equal(r.lookup(1, "a", 700).kind, "drop");
  assert.equal(r.lookup(2, "a", 700).kind, "drop");
});

test("получатель: индекс вне кольца отбрасывается, переполнение считается", () => {
  const r = new ReceiveRing<string>({ ...TIMING, ring: 16 });
  assert.equal(r.lookup(16, "a", 0).kind, "drop");
  assert.equal(r.lookup(1e9, "a", 0).kind, "drop");
  for (let e = 0; e < 16; e++) r.advance(e, false, e);
  assert.equal(r.overruns, 0);
  r.advance(16, false, 16);
  assert.equal(r.overruns, 1);
});

test("ключ чужой эпохи в том же слоте не принимается", () => {
  const r = new ReceiveRing<string>(TIMING);
  r.advance(65, false, 0);
  r.set(1, "a", "старый");
  assert.equal(r.lookup(1, "a", 0).kind, "hold");
});

test("отправитель: первая эпоха сразу, следующая через 150 мс, при Remove сразу", () => {
  const s = new SendKeys<string>(TIMING);
  assert.equal(s.current(0), null);
  s.advance(1, "k1", false, 0);
  assert.equal(s.current(0)?.epoch, 1);
  s.advance(2, "k2", false, 1000);
  assert.equal(s.current(1149)?.epoch, 1);
  assert.equal(s.current(1150)?.epoch, 2);
  s.advance(3, "k3", false, 2000);
  s.advance(4, "k4", true, 2050);
  assert.equal(s.current(2050)?.epoch, 4);
  assert.equal(s.current(2150)?.epoch, 4); // отложенная эпоха 3 назад не возвращает
});

test("повтор эпохи и ключа не заменяет поставленный ключ", () => {
  const r = new ReceiveRing<string>(TIMING);
  r.advance(1, false, 0);
  r.set(1, "a", "первый");
  r.set(1, "a", "второй");
  r.advance(1, false, 10);
  assert.deepEqual(r.lookup(1, "a", 20), { kind: "key", key: "первый" });
});

test("кольцо 64: девять входов по 4 в секунду и массовый выход не стирают ключи досрочно", () => {
  for (const gap of [10, 16, 20, 50]) {
    const r = new ReceiveRing<string>(TIMING);
    let at = 0;
    let epoch = 0;
    for (let i = 0; i < 9; i++) r.advance(epoch++, false, (at += 250));
    for (let i = 0; i < 200; i++) r.advance(epoch++, true, (at += gap));
    assert.equal(r.overruns, 0, `промежуток ${gap} мс`);
  }
});

test("окно повтора: повтор и старьё отвергаются, перестановка проходит", () => {
  const w = new ReplayWindow(16);
  assert.ok(w.accept(0));
  assert.ok(!w.accept(0));
  assert.ok(w.accept(10));
  assert.ok(w.accept(3));
  assert.ok(!w.accept(3));
  assert.equal(w.lateMax, 7);
  assert.ok(w.accept(100));
  assert.ok(!w.accept(84)); // ровно за окном
  assert.ok(w.accept(85));
  assert.ok(!w.accept(10));
});
