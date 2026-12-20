// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Группа звонка через заглушку DS без медиа: вход, всплеск, выход, сбой коммитера.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CallAgent } from "../dist/node/agent.js";
import { DeliveryService } from "../dist/node/ds.js";
import { mls } from "../dist/node/mls.js";

const PORT = 18991;
const ds = new DeliveryService({
  port: PORT,
  bind: "127.0.0.1",
  sfuPort: 1,
  apiKey: "k",
  apiSecret: "s",
});
await ds.start();
after(() => ds.stop());
const enc = (i) => i.toString(16).padStart(16, "0");

async function peer(room, i, o) {
  const a = new CallAgent(`${room}-${i}`, o);
  a.last = null;
  a.on("key", (e) => {
    if (e.t === "epoch") a.last = e;
    if (e.t === "pause") a.paused = e.on;
  });
  await a.connect(`ws://127.0.0.1:${PORT}/ds`);
  a.go = () => a.join(room, enc(i));
  return a;
}
async function until(f, ms = 8000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`не дождались: ${f}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const same = (peers) => peers.every((p) => p.last && p.last.epoch === peers[0].last?.epoch);

test("вход, одинаковые ключи, выход меняет ключ", async () => {
  const p = [];
  for (let i = 0; i < 3; i++) {
    p.push(await peer("a", i));
    p[i].go();
    await until(() => p[i].last);
  }
  await until(() => same(p));
  for (const x of p) for (let i = 0; i < 3; i++) x.watch(`a-${i}`, enc(i));
  p[2].leave();
  const before = p[0].last.epoch;
  await until(() => p[0].last.epoch > before && same([p[0], p[1]]));
  assert.equal(p[0].last.removal, true);
  assert.equal(p[0].last.recv.find((k) => k.device === "a-1").key, p[1].last.send);
  assert.notEqual(p[0].last.send, p[1].last.send);
  assert.equal(
    p[0].last.recv.some((k) => k.device === "a-2"),
    false,
  );
  p.forEach((x) => x.close());
});

test("всплеск: входы копятся в один commit, темп не выше 4 эпох в секунду", async () => {
  const first = await peer("b", 0);
  first.go();
  await until(() => first.last);
  const rest = await Promise.all(Array.from({ length: 30 }, (_, i) => peer("b", i + 1)));
  const from = ds.log.length;
  for (const r of rest) {
    r.go();
    await new Promise((x) => setTimeout(x, 30));
  }
  await until(() => same([first, ...rest]));
  const log = ds.log.slice(from);
  assert.equal(
    log.reduce((n, c) => n + c.adds, 0),
    30,
  );
  for (let i = 1; i < log.length; i++) assert.ok(log[i].at - log[i - 1].at >= 249);
  assert.ok(log.length <= 6, `эпох ${log.length}`);
  [first, ...rest].forEach((x) => x.close());
});

test("Remove при молчащем коммитере: второй кандидат, паузы медиа нет", async () => {
  const p = [];
  for (let i = 0; i < 4; i++) {
    p.push(await peer("c", i));
    p[i].go();
    await until(() => p[i].last);
  }
  await until(() => same(p));
  for (const x of p) x.o.ignoreDesignations = 0;
  const order = p.slice(0, 3).sort((a, b) => a.rttMs - b.rttMs);
  order[0].o.ignoreDesignations = 1;
  const t0 = Date.now();
  p[3].leave();
  const e = p[0].last.epoch;
  await until(() => p[0].last.epoch > e);
  assert.ok(Date.now() - t0 < 500, `${Date.now() - t0} мс`);
  assert.equal(p[0].pauses + p[1].pauses + p[2].pauses, 0);
  p.forEach((x) => x.close());
});

test("оба кандидата молчат дольше 2 с: пауза и возобновление", async () => {
  const p = [];
  for (let i = 0; i < 4; i++) {
    p.push(await peer("d", i));
    p[i].go();
    await until(() => p[i].last);
  }
  await until(() => same(p));
  for (const x of p.slice(0, 3)) x.o.ignoreDesignations = 2;
  p[3].leave();
  await until(() => p[0].paused === true);
  await until(() => p[0].paused === false && p[0].last.removal);
  p.forEach((x) => x.close());
});

test("пауза медиа держится, пока не применены все просроченные Remove; чужая эпоха её не отменяет", async () => {
  const a = new CallAgent("solo");
  const pauses = [];
  a.on("key", (e) => e.t === "pause" && pauses.push(e.on));
  a.o.removePauseMs = 20;
  a.inGroup = true;
  a.own = enc(1);
  let members = ["solo", "x", "y"];
  a.device = { epoch: () => 5, members: () => members, mediaKey: () => Buffer.alloc(32) };
  const remove = (device) =>
    a.handle({ t: "proposal", id: 1, epoch: 99, kind: "remove", device, msg: "" });
  remove("x");
  remove("y");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(pauses, [true]);
  members = ["solo", "y"];
  a.entered(6, ["x"], false);
  assert.deepEqual(pauses, [true]);
  members = ["solo"];
  a.entered(7, ["y"], false);
  assert.deepEqual(pauses, [true, false]);
});

test("удаление и повторный вход того же устройства в одном commit-е: удаление, отсчёт снят", async () => {
  const a = new CallAgent("solo");
  const got = [];
  a.on("key", (e) => got.push(e));
  a.o.removePauseMs = 20;
  a.inGroup = true;
  a.own = enc(1);
  a.device = { epoch: () => 5, members: () => ["solo", "x"], mediaKey: () => Buffer.alloc(32) };
  a.handle({ t: "proposal", id: 1, epoch: 99, kind: "remove", device: "x", msg: "" });
  a.entered(6, ["x"], false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(got.find((e) => e.t === "epoch").removal, true);
  assert.equal(
    got.some((e) => e.t === "pause"),
    false,
  );
});

test("MLS сообщает удалённых по Remove в commit-е, даже если устройство тут же вошло снова", () => {
  const group = Buffer.from("rejoin");
  const ds = new mls.DeliverySigner("ds");
  const [a, b, x1, x2] = ["a", "b", "x", "x"].map((n) => new mls.CallDevice(n));
  a.createGroup(group, ds.publicInfo());
  const commit = (proposals, joining) => {
    for (const p of proposals)
      for (const m of [a, b].slice(0, a.members(group).includes("b") ? 2 : 1)) m.receive(p);
    const c = a.commitPending(group);
    a.mergePending(group);
    if (a.members(group).length > 2) b.receive(c.commit);
    if (joining && c.welcome) joining.join(c.welcome);
    return c;
  };
  commit([ds.proposeAdd(group, a.epoch(group), b.keyPackage())], b);
  commit([ds.proposeAdd(group, a.epoch(group), x1.keyPackage())], x1);
  assert.deepEqual(a.lastRemoved(), []);
  const e = a.epoch(group);
  commit(
    [ds.proposeRemove(group, e, a.leafIndex(group, "x")), ds.proposeAdd(group, e, x2.keyPackage())],
    x2,
  );
  assert.ok(a.members(group).includes("x"));
  assert.deepEqual(a.lastRemoved(), ["x"]);
  assert.deepEqual(b.lastRemoved(), ["x"]);
});

test("сбой на сообщении DS останавливает отправку, очередь не рвётся, следующая эпоха снимает паузу", () => {
  const a = new CallAgent("solo");
  const got = [];
  a.on("key", (e) => got.push(e));
  a.inGroup = true;
  a.own = enc(1);
  let epoch = 5;
  a.device = {
    epoch: () => epoch,
    members: () => ["solo"],
    mediaKey: () => Buffer.alloc(32),
    receive: () => {
      throw new Error("негодный commit");
    },
  };
  a.process({ t: "commit", epoch: 6, msg: "" });
  assert.deepEqual(got, [{ t: "pause", on: true }]);
  assert.equal(a.failures.length, 1);
  a.device.receive = () => ++epoch;
  a.device.lastRemoved = () => [];
  a.process({ t: "commit", epoch: 6, msg: "" });
  assert.equal(got.at(-2).t, "epoch");
  assert.deepEqual(got.at(-1), { t: "pause", on: false, epoch: 6 });
});
