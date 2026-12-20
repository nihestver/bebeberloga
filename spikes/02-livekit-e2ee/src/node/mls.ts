// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Загрузка napi-обвязки MLS (mls-ffi) и типы сообщений между устройством и заглушкой DS.

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export interface CallDevice {
  keyPackage(): Buffer;
  createGroup(groupId: Buffer, externalSender: Buffer): void;
  commitPending(groupId: Buffer): { commit: Buffer; welcome?: Buffer };
  mergePending(groupId: Buffer): number;
  clearPending(groupId: Buffer): void;
  join(welcome: Buffer): number;
  receive(message: Buffer): number | null;
  epoch(groupId: Buffer): number;
  members(groupId: Buffer): string[];
  /** Удалённые последним применённым commit-ом — по его Remove-предложениям. */
  lastRemoved(): string[];
  leafIndex(groupId: Buffer, name: string): number;
  mediaKey(groupId: Buffer, deviceId: Buffer, trackClass: number, encryptorId: Buffer): Buffer;
}
export interface DeliverySigner {
  publicInfo(): Buffer;
  proposeAdd(groupId: Buffer, epoch: number, keyPackage: Buffer): Buffer;
  proposeRemove(groupId: Buffer, epoch: number, leaf: number): Buffer;
}
interface Addon {
  CallDevice: new (name: string) => CallDevice;
  DeliverySigner: new (name: string) => DeliverySigner;
}

export const APP_ROOT = resolve(__dirname, "..", "..");
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const mls = require(process.env.S2_ADDON ?? join(APP_ROOT, "bin", "s2-mls.node")) as Addon;

export const deviceId = (name: string): Buffer =>
  createHash("sha256").update(`s2-device:${name}`).digest().subarray(0, 16);

export const b64 = (b: Buffer): string => b.toString("base64");
export const un64 = (s: string): Buffer => Buffer.from(s, "base64");

/** Устройство → DS. */
export type ToDs =
  | { t: "join"; device: string; room: string; keyPackage: string; rttMs: number }
  | { t: "created"; leaves: Record<string, number> }
  | { t: "commit"; epoch: number; commit: string; welcome?: string; ids: number[] }
  | { t: "leaves"; epoch: number; leaves: Record<string, number> }
  | { t: "leave" }
  | { t: "ping"; n: number };

/** DS → устройство. */
export type FromDs =
  | { t: "joinAck"; token: string; groupId: string; create: boolean; externalSender: string }
  | {
      t: "proposal";
      id: number;
      epoch: number;
      kind: "add" | "remove";
      device: string;
      msg: string;
    }
  | { t: "designate"; epoch: number }
  | { t: "accepted"; epoch: number }
  | { t: "rejected"; epoch: number }
  | { t: "commit"; epoch: number; ids: number[]; msg: string }
  | { t: "welcome"; epoch: number; msg: string }
  | { t: "removed" }
  | { t: "pong"; n: number };
