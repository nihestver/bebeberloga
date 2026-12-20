// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Функциональная проверка на одной машине: три участника, каждый режим, звук и видео у всех.
// Её же запускают на стендах Windows и Linux.

import { arch, platform, release } from "node:os";
import { Bench, settled, sleep, stats } from "./bench";
import type { Mode } from "../shared/config";

const modes = (process.env.S2_MODES ?? "own,lk").split(",") as Mode[];
const codecs = (process.env.S2_CODECS ?? "vp8").split(",") as ("vp8" | "vp9" | "h264" | "h265")[];
const kind = process.env.S2_WINDOWS === "headless" ? "headless" : "electron";

async function main(): Promise<void> {
  const b = new Bench({
    ...(process.env.S2_REMOTE ? { remote: process.env.S2_REMOTE } : {}),
  });
  let failed = 0;
  await b.start();
  try {
    for (const mode of modes)
      for (const codec of codecs) {
        const room = b.room();
        const cfg = b.config(room, {
          mode,
          transform: process.env.S2_TRANSFORM === "streams" ? "streams" : "script",
          video: {
            codec,
            simulcast: codec !== "vp9",
            ...(codec === "vp9" ? { svc: "L3T3_KEY" } : {}),
            width: 1280,
            height: 720,
            fps: 30,
            kbps: 1700,
          },
        });
        const peers = [];
        try {
          for (let i = 1; i <= 3; i++) {
            const p = await b.open(kind, `p${i}`, cfg);
            peers.push(p);
            await p.call("join");
          }
          await settled(peers, true);
          await Promise.all(peers.map((p) => stats(p, true)));
          await sleep(4000);
          const s = await Promise.all(peers.map((p) => stats(p)));
          const out = s[0]?.sent;
          console.log(
            JSON.stringify({
              os: `${platform()} ${release()} ${arch()}`,
              mode,
              codec,
              ok: true,
              fps: s.map((x) => Object.values(x.video).map((v) => Math.round(v.frames / 4))),
              gaps: s.map((x) => Object.values(x.audio).reduce((n, a) => n + a.gaps.length, 0)),
              encoder: Object.values(out ?? {})
                .flat()
                .filter((x) => x["type"] === "outbound-rtp" && x["encoderImplementation"])
                .map((x) => `${x["encoderImplementation"]} ${x["frameHeight"]}`),
              drops: s.map((x) =>
                x.worker?.tracks.reduce(
                  (n, t) =>
                    n + t.dropAuth + t.dropFormat + t.dropTimeout + t.dropBehind + t.dropReplay,
                  0,
                ),
              ),
              events: s.flatMap((x) => x.events).slice(0, 5),
            }),
          );
        } catch (e) {
          failed++;
          const s = await Promise.all(peers.map((p) => stats(p).catch(() => null)));
          console.log(JSON.stringify({ mode, codec, ok: false, error: String(e) }));
          if (process.env.S2_DEBUG)
            console.log(
              JSON.stringify(
                s.map(
                  (x) =>
                    x && {
                      marks: x.marks,
                      audio: x.audio,
                      video: x.video,
                      worker: x.worker?.tracks,
                      events: x.events,
                      recv: Object.keys(x.recv),
                    },
                ),
                null,
                1,
              ).slice(0, 6000),
            );
        } finally {
          await b.close(peers);
        }
      }
  } finally {
    await b.stop();
  }
  process.exit(failed ? 1 : 0);
}
void main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
