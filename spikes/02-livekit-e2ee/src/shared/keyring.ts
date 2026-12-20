// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Правила смены ключа из `CRYPTO.md` §5.3 без привязки к WebRTC: кольцо получателя и выбор
// ключа отправителя. Время передаётся снаружи, поэтому правила проверяются тестами без ожиданий.

export interface Timing {
  ring: number; // KEY_RING
  switchMs: number; // MEDIA_KEY_SWITCH_DELAY
  overlapMs: number; // MEDIA_KEY_OVERLAP
  holdMs: number; // MEDIA_KEY_HOLD
  holdFrames: number; // предел удержанных кадров на трек
}

export const TIMING: Timing = {
  ring: 64,
  switchMs: 150,
  overlapMs: 2000,
  holdMs: 500,
  holdFrames: 64,
};

export const keyIndex = (epoch: number, base: number, ring: number): number =>
  (base + epoch) % ring;

export type Verdict<K> = { kind: "key"; key: K } | { kind: "hold" } | { kind: "drop" };

interface Slot<K> {
  epoch: number;
  eraseAt: number;
  keys: Map<string, K>;
}

/** Ключи приёма по эпохам; `id` — «устройство, экземпляр шифратора». */
export class ReceiveRing<K> {
  private slots: (Slot<K> | undefined)[];
  private latest: number | null = null;
  /** Слоты, ключ в которых стёрт раньше срока (кольцо переполнилось). */
  overruns = 0;
  readonly t: Timing;
  private base: number;

  constructor(t: Timing, base = 0) {
    this.t = t;
    this.base = base;
    this.slots = new Array(t.ring).fill(undefined);
  }

  get epoch(): number | null {
    return this.latest;
  }

  /** Commit применён: новый слот, срок жизни прежних. */
  advance(epoch: number, removal: boolean, now: number): void {
    if (this.latest !== null && epoch <= this.latest) return;
    const i = keyIndex(epoch, this.base, this.t.ring);
    this.expire(now);
    if (this.slots[i] && this.slots[i].epoch !== epoch) this.overruns++;
    const until = now + (removal ? this.t.holdMs : this.t.overlapMs);
    for (const s of this.slots) if (s && s.epoch < epoch) s.eraseAt = Math.min(s.eraseAt, until);
    this.slots[i] = { epoch, eraseAt: Infinity, keys: new Map() };
    this.latest = epoch;
  }

  /** Ключ ставится один раз: замена обнулила бы окно повтора, которое живёт вместе с ключом. */
  set(epoch: number, id: string, key: K): void {
    const s = this.slots[keyIndex(epoch, this.base, this.t.ring)];
    if (s?.epoch === epoch && !s.keys.has(id)) s.keys.set(id, key);
  }

  expire(now: number): void {
    for (let i = 0; i < this.slots.length; i++)
      if ((this.slots[i]?.eraseAt ?? Infinity) <= now) this.slots[i] = undefined;
  }

  size(now: number): number {
    this.expire(now);
    return this.slots.filter(Boolean).length;
  }

  lookup(index: number, id: string, now: number): Verdict<K> {
    if (index >= this.t.ring) return { kind: "drop" };
    this.expire(now);
    const key = this.slots[index]?.keys.get(id);
    if (key !== undefined) return { kind: "key", key };
    if (this.latest === null) return { kind: "hold" }; // Welcome ещё не пришёл
    const ahead =
      (index - keyIndex(this.latest, this.base, this.t.ring) + this.t.ring) % this.t.ring;
    // 0 — эпоха известна, но ключ этого шифратора ещё выводится; больше половины кольца — позади
    return ahead <= this.t.ring / 2 ? { kind: "hold" } : { kind: "drop" };
  }
}

/** Ключ отправителя: новейшая эпоха, применённая не менее `switchMs` назад; при Remove — сразу. */
export class SendKeys<K> {
  private waiting: { epoch: number; key: K; at: number }[] = [];
  private active: { epoch: number; key: K } | null = null;
  readonly t: Timing;

  constructor(t: Timing) {
    this.t = t;
  }

  advance(epoch: number, key: K, removal: boolean, now: number): void {
    this.waiting.push({
      epoch,
      key,
      at:
        removal || (this.active === null && this.waiting.length === 0)
          ? now
          : now + this.t.switchMs,
    });
  }

  current(now: number): { epoch: number; key: K } | null {
    while (this.waiting.some((w) => w.at <= now)) {
      const due = this.waiting.filter((w) => w.at <= now);
      const best = due.reduce((a, b) => (b.epoch > a.epoch ? b : a));
      if (!this.active || best.epoch > this.active.epoch)
        this.active = { epoch: best.epoch, key: best.key };
      const floor = this.active.epoch;
      this.waiting = this.waiting.filter((w) => w.epoch > floor);
    }
    return this.active;
  }
}
