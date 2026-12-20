# S2. E2EE звонка в LiveKit с ключами из MLS

Одноразовый стенд к промпту [S2](../../docs/prompts/S2-livekit-e2ee.md). Итоги и замеры — [REPORT.md](REPORT.md), состояние — [STATUS.md](STATUS.md).

Звонок идёт через настоящий LiveKit; ключ каждого участника выводится из группы MLS звонка ([CRYPTO.md §5](../../docs/protocol/CRYPTO.md)). Delivery Service заменяет заглушка. Источники синтетические — тон и картинка с меткой времени; микрофон, камеру и экран стенд не открывает.

## Состав

| Что | Где |
|---|---|
| Группа звонка на OpenMLS (код спайка S1), вывод ключей через exporter | `mls-ffi/` |
| Заглушка DS: Add и Remove от external sender, назначение коммитера, прокси сигналинга | `src/node/ds.ts` |
| Устройство в звонке: MLS, ключи медиа, пауза при задержке Remove | `src/node/agent.ts` |
| Формат кадра RFC 9605, разметка по кодекам, кольцо ключей, окно повтора | `src/shared/` |
| Свой worker шифрования (вариант Б) | `src/page/cryptor.worker.ts` |
| Штатное E2EE `livekit-client` со своим KeyProvider (вариант А) и подключение варианта Б | `src/page/e2ee.ts` |
| Сценарии замеров | `src/node/run.ts` |

Режим `off` (без E2EE) есть только в сценариях, для сравнения задержки и CPU. В ручном режиме его нет.

## Запуск

Нужны Node 22, Rust из `mise.toml`, `just`; на macOS — Homebrew (бутылка LiveKit), для сценария `loss` и сборки под Linux — Docker.

```bash
cd spikes/02-livekit-e2ee
```

```bash
just setup
```

```bash
just manual
```

`just manual` открывает три окна в одном звонке; LiveKit, DS и агенты работают в том же процессе. Быстрая проверка обоих вариантов — `just smoke`, модульные тесты — `just test`, 12 часов кадров через worker в сжатом времени — `just frames` (около 2 минут, пишет `results/frames.json`).

Если Electron запускается из терминала, где задана `ELECTRON_RUN_AS_NODE`, рецепты её снимают сами.

## Сценарии

`just run <сценарий>` печатает строки JSON и пишет `results/<сценарий>.json`.

| Сценарий | Что проверяет |
|---|---|
| `call` | Звонок на 10: разрывы и фризы у остальных при входе и выходе, время до первого звука |
| `lag` | Получатель применяет commit позже остальных (`S2_LAG`, мс); `S2_SWITCH` — задержка перехода отправителя, `S2_TRANSFORM=streams` — `createEncodedStreams` вместо `RTCRtpScriptTransform` |
| `overhead` | Задержка кадра и CPU: без E2EE, вариант Б, вариант А по очереди |
| `leak` | Кадры, какими их отдаёт SFU, и громкость в RTP |
| `spoof` | Сервер объявляет трек незашифрованным: открытый трек появляется позже и раньше остальных |
| `backup` | Сервер запрашивает запасной кодек; контрольные прогоны без защиты при создании |
| `quality` | Слои simulcast и SVC, adaptive stream, dynacast, RED, FEC, DTX, кодировщик |
| `jitter` | Задержка видео с одним и двумя соединениями при RTT 70 мс, с потерями и без (`S2_DELAY`, `S2_LOSS`) |
| `soak` | 12 часов ключей звонка в сжатом времени; `S2_VARIANT` = `A` или `B` — ответы на вопрос №84 |
| `churn` | Долгий звонок: гость входит и выходит `S2_CYCLES` раз, растут ли CPU и память |
| `steady` | Звонок без входов и выходов: память и CPU окна раз в 10 с, наклон на 12 часов (`S2_MINUTES`, `S2_WARMUP_MIN`) |
| `failsafe` | Установка преобразования бросает исключение (`S2_BREAK`): соединение закрыто, у SFU нет кадров |
| `loss` | NACK, RTX, PLI, RED при потерях (`S2_LOSS`, %) |
| `enter` | Время входа и задержка; варианты вперемежку (`S2_VARIANTS`: `direct`, `direct-2pc`, `turn-udp`, `turn-tls`), `S2_ROUNDS` кругов по `S2_CYCLES` входов; `S2_LIGHT=1` — малый трафик |
| `agents` | Группа без медиа: сбой коммитера, массовый выход |

Замеры запускай по одному: порты общие, а посторонняя нагрузка портит задержку.

## Через удалённый сервер

`scripts/vps.sh` поднимает LiveKit, DS и при необходимости coturn в проекте стенда агента `bb-agent` на его портах ([WORKFLOW.md](../../docs/dev/WORKFLOW.md#стенд-агента)). Адрес — ssh-алиас из `S2_SSH` (по умолчанию `bb-claude`). Ключи и пароли случайные на каждый запуск.

```bash
just addon-linux
```

```bash
scripts/vps.sh up
```

```bash
scripts/vps.sh run call
```

```bash
scripts/vps.sh down
```

TURN по TLS: `scripts/vps.sh up-turn`, затем `S2_VARIANTS=direct,turn-tls scripts/vps.sh run enter`. Сертификат самоподписанный: окна Electron принимают только его, по отпечатку.
