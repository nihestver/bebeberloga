#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bebeberloga contributors
# SPDX-License-Identifier: Apache-2.0
#
# Stop: быстрый линт того, что изменено, перед тем как агент закончит ответ. Тесты не запускает.
#   server/       golangci-lint по всему модулю (кэш общий с just lint-go)
#   clients/web/  eslint только по изменённым файлам
# Изменено — незакоммиченное, новые файлы и коммиты ветки от точки расхождения с origin/main. На main
# и без origin/main — только незакоммиченное и новые файлы. Удалённые файлы пропускаются.
#
# Код 2 — есть ошибки линта, текст в stderr: Claude Code продолжает работу и исправляет. Если Claude уже
# продолжает из-за этого хука (stop_hook_active), второй раз не блокирует, а показывает предупреждение.
# Линтер не запустился (нет инструмента, сбой, не уложился в срок) — сообщение и код 0: полная проверка — в CI.
# Вручную или из другого агента: .claude/hooks/quick-lint.sh </dev/null
set -uo pipefail

# Срок на все линтеры, с. Меньше timeout хука в settings.json: по нему Claude Code обрывает хук молча.
LIMIT="${BB_QUICK_LINT_TIMEOUT:-60}"
# Больше файлов командная строка Windows может не вместить — тогда eslint проверяет весь клиент.
MAX_FILES=200
SKIPPED=100   # код задачи «инструмента нет»: причина — в её выводе

cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}" || exit 0
INPUT=""
[[ -t 0 ]] || INPUT=$(cat)

changed_files() { # имена через NUL: пробелы и кириллица — как есть
  local base=HEAD
  if [[ "$(git branch --show-current)" != main ]]; then
    base=$(git merge-base HEAD origin/main 2>/dev/null) || base=HEAD
  fi
  git diff --name-only -z --no-renames --diff-filter=d "$base" --
  git ls-files -z --others --exclude-standard
}

lint_server() {
  cd server || return
  command -v golangci-lint >/dev/null 2>&1 || { echo "нет golangci-lint (mise install)"; return "$SKIPPED"; }
  golangci-lint version 2>/dev/null | grep -Eq 'version v?2\.' || { echo "нужен golangci-lint v2 (mise install)"; return "$SKIPPED"; }
  golangci-lint run --allow-parallel-runners ./...
}

lint_web() { # $@ = файлы относительно clients/web
  cd clients/web || return
  [[ -x node_modules/.bin/eslint ]] || { echo "нет eslint (pnpm install в clients/web)"; return "$SKIPPED"; }
  command -v node >/dev/null 2>&1 || { echo "нет node (mise install)"; return "$SKIPPED"; }
  node_modules/.bin/eslint --no-warn-ignored "$@"
}

go_changed=0
web_files=()
while IFS= read -r -d '' file; do
  case "$file" in
    server/*.go | server/go.mod | server/.golangci.yml) go_changed=1 ;;
    clients/web/*.ts | clients/web/*.tsx | clients/web/*.js | clients/web/*.mjs) web_files+=("${file#clients/web/}") ;;
  esac
done < <(changed_files 2>/dev/null)
[[ $go_changed -eq 1 || ${#web_files[@]} -gt 0 ]] || exit 0
[[ ${#web_files[@]} -le $MAX_FILES ]] || web_files=(.)

TMP=$(mktemp -d) || exit 0
stop() { { kill -TERM -- "-$1" || kill -TERM "$1"; } 2>/dev/null; } # группа процессов задачи $1
trap 'rm -rf "$TMP"' EXIT
trap 'for pid in ${pids[@]+"${pids[@]}"}; do stop "$pid"; done; exit 0' INT TERM HUP   # хук прервали
export NO_COLOR=1

names=(); pids=()
start() { # $1 = название; дальше — функция и аргументы
  names+=("$1")
  "${@:2}" >"$TMP/${#pids[@]}" 2>&1 </dev/null &
  pids+=("$!")
}
set -m   # каждая задача — в своей группе процессов: по сроку останавливается вместе с дочерними
[[ $go_changed -eq 1 ]] && start "golangci-lint (server)" lint_server
[[ ${#web_files[@]} -gt 0 ]] && start "eslint (clients/web)" lint_web "${web_files[@]}"
set +m

errors=""; notes=""
SECONDS=0
for i in "${!pids[@]}"; do
  pid="${pids[$i]}"; name="${names[$i]}"
  while kill -0 "$pid" 2>/dev/null && ((SECONDS < LIMIT)); do sleep 0.1; done
  if kill -0 "$pid" 2>/dev/null; then
    disown "$pid" 2>/dev/null   # иначе bash сам напишет в stderr «Terminated»
    stop "$pid"
    notes+="$name: пропущен — не уложился в $LIMIT с"$'\n'
    continue
  fi
  rc=0; wait "$pid" 2>/dev/null || rc=$?
  output=$(head -n 80 "$TMP/$i")
  case $rc in
    0) ;;
    1) errors+="$name:"$'\n'"$output"$'\n' ;;
    "$SKIPPED") notes+="$name: пропущен — $output"$'\n' ;;
    *) notes+="$name: не отработал, код $rc — $(tail -n 3 <<<"$output")"$'\n' ;;
  esac
done

warn() { # показать пользователю, не останавливая работу: поле systemMessage
  local text="$1"
  text="${text//\\/\\\\}"; text="${text//\"/\\\"}"; text="${text//$'\n'/\\n}"; text="${text//$'\t'/ }"
  printf '{"systemMessage":"%s"}\n' "$(tr -d '\000-\037' <<<"$text")"
}

if [[ -n "$errors" ]] && ! grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true' <<<"$INPUT"; then
  printf 'quick-lint: линтер нашёл ошибки. Исправь их, правила не отключай.\n%s%s' "$errors" "$notes" >&2
  exit 2
fi
if [[ -n "$errors" ]]; then
  warn "quick-lint: ошибки линта остались, повторно не блокирую — их покажет just lint и CI"$'\n'"$errors$notes"
elif [[ -n "$notes" ]]; then
  warn "quick-lint: проверено не всё, полная проверка — в CI"$'\n'"$notes"
fi
exit 0
