// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Сообщения между окном участника и хостом стенда, настройки прогона.

/** lk — штатное E2EE livekit-client; own — свой worker; off — без E2EE, только для сравнения. */
export type Mode = "lk" | "own" | "off";

export interface PeerConfig {
  room: string;
  mode: Mode;
  sfuUrl: string;
  audio: boolean;
  /** Тон прерывается раз в секунду: проверка DTX. */
  speech: boolean;
  dtx: boolean;
  red: boolean;
  video: null | {
    codec: "vp8" | "vp9" | "h264" | "h265";
    simulcast: boolean;
    svc?: string;
    width: number;
    height: number;
    fps: number;
    kbps: number;
  };
  adaptive: boolean;
  dynacast: boolean;
  relayOnly: boolean;
  iceServers?: RTCIceServer[];
  singlePc: boolean;
  /** own: не объявлять шифрование серверу, иначе livekit-client выключает RED. Для lk не действует. */
  undeclared: boolean;
  /** Убрать расширение RTP с громкостью из предложения. */
  stripAudioLevel: boolean;
  /** Наблюдатель: в группу звонка не входит, снимает кадры как их отдаёт SFU. */
  observe: boolean;
  /** Сколько кадров на трек сохранить для сверки «открытое — шифртекст». */
  tap: number;
  timing?: Partial<import("./keyring").Timing>;
  transform: "streams" | "script";
  keySize: 128 | 256;
  /** Разрешить серверу запросить запасной кодек (только проверка `backup`). */
  backupCodec: boolean;
  /** own: преобразование на каждом RTCRtpSender и RTCRtpReceiver сразу при создании. */
  guard: boolean;
  /** Нестандартный флаг Chromium encodedInsertableStreams: без преобразования кадры не идут. */
  legacyFlag: boolean;
  /** Проверка `failsafe`: n-я установка преобразования бросает исключение, как InvalidState в Chromium. */
  breakTransform?: number;
}

/** Итоговая конфигурация ADR-0035. */
export const DEFAULTS: Omit<PeerConfig, "room" | "sfuUrl"> = {
  mode: "own",
  audio: true,
  speech: false,
  dtx: false,
  red: true,
  video: null,
  adaptive: true,
  dynacast: true,
  relayOnly: false,
  singlePc: true,
  undeclared: true,
  stripAudioLevel: true,
  observe: false,
  tap: 0,
  transform: "script",
  keySize: 128,
  backupCodec: false,
  guard: true,
  legacyFlag: false,
};

export interface TapFrame {
  track: string;
  kind: string;
  codec: string;
  key: boolean;
  clear: number;
  plain?: string; // base64
  wire: string; // base64
}

/** Счётчики worker-а по одному треку. */
export interface CryptoStats {
  track: string;
  dir: "send" | "recv";
  codec: string;
  frames: number;
  bytes: number;
  held: number;
  heldMaxMs: number;
  dropNoKey: number; // отправка без ключа или пауза
  dropBehind: number;
  dropTimeout: number;
  dropAuth: number;
  dropFormat: number;
  dropReplay: number;
  keyRequests: number;
  /** Длительность шифрования или расшифровки кадра без ожидания ключа, мкс. */
  p50us: number;
  p99us: number;
  maxUs: number;
}
