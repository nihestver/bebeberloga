#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bebeberloga contributors
# SPDX-License-Identifier: Apache-2.0
#
# docker compose pull с повторами: связь сервера с реестром образов бывает нестабильной — соединение
# рвётся, имя не разрешается, загрузка зависает. Зависшая попытка обрывается по времени. Уже скачанные
# слои Docker хранит, поэтому следующая попытка докачивает остальное.
#
# Запускается на сервере в каталоге Compose-проекта; рецепт deploy-test передаёт скрипт по SSH:
#   ssh bb-test 'cd ~/bebeberloga && bash -s' < tools/deploy/pull-retry.sh
#
# Худший случай — 5 попыток по 300 с и паузы 10 + 20 + 30 + 40 с, около 27 минут: timeout-minutes
# в deploy-test.yml должен быть больше.
set -euo pipefail

main() {
  local attempts="${BB_PULL_ATTEMPTS:-5}" limit="${BB_PULL_TIMEOUT:-300}" pause="${BB_PULL_PAUSE:-10}"
  local n status
  for ((n = 1; n <= attempts; n++)); do
    status=0
    # stdin закрыт: при запуске через bash -s там текст этого скрипта
    timeout -k 10 "$limit" docker compose pull </dev/null || status=$?
    if [ "$status" = 0 ]; then return 0; fi
    if [ "$status" = 124 ] || [ "$status" = 137 ]; then
      echo "pull: попытка $n из $attempts не уложилась в $limit с" >&2
    else
      echo "pull: попытка $n из $attempts завершилась с кодом $status" >&2
    fi
    if [ "$n" -lt "$attempts" ]; then sleep "$((pause * n))"; fi
  done
  echo "pull: образы не скачаны за $attempts попыток" >&2
  return 1
}

main
