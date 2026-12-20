// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Защита от повтора кадров (RFC 9605 §9.3). Окно — одно на ключ, то есть на «устройство, класс,
// encryptor_id, эпоха»: счётчик CTR общий для всех треков шифратора, и окно на трек позволило бы
// серверу проиграть старые кадры во втором треке с тем же ключом.

export const REPLAY_WINDOW = 1024;

export class ReplayWindow {
  private seen: Float64Array;
  private top = -1;
  /** На сколько номеров опоздал самый поздний принятый кадр: запас окна. */
  lateMax = 0;

  constructor(size = REPLAY_WINDOW) {
    this.seen = new Float64Array(size).fill(-1);
  }

  /** Номер ещё не встречался и не старше окна. Вызывать после проверки тега: чужой кадр окно не двигает. */
  accept(ctr: number): boolean {
    const size = this.seen.length;
    if (ctr <= this.top - size || this.seen[ctr % size] === ctr) return false;
    this.seen[ctr % size] = ctr;
    this.lateMax = Math.max(this.lateMax, this.top - ctr);
    this.top = Math.max(this.top, ctr);
    return true;
  }
}
