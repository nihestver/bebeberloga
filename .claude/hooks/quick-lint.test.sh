#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bebeberloga contributors
# SPDX-License-Identifier: Apache-2.0
#
# Тесты quick-lint.sh: какие файлы попадают в проверку, коды выхода, повторный вызов, пропуск без
# инструмента и по сроку. Линтеры — заглушки, репозиторий — временный. Запуск: just test-hooks.
set -euo pipefail

HOOK="$(cd "$(dirname "$0")" && pwd)/quick-lint.sh"
BASH_BIN="$(command -v bash)"
GIT_BIN="$(command -v git)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
REPO="$WORK/repo"; BIN="$WORK/bin"; CALLS="$WORK/calls"
failed=0

# Настройки git того, кто запускает тест (подпись коммитов, хуки), на временный репозиторий не влияют.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid

# Заглушки создаются один раз (macOS долго проверяет каждый новый исполняемый файл), а поведение читают из *.do.
stub() { # $1 = путь; stdin = тело сценария
  { echo "#!$BASH_BIN"; cat; } > "$1"
  chmod +x "$1"
}
mkdir -p "$BIN" "$WORK/tools"
stub "$BIN/git" <<<"exec \"$GIT_BIN\" \"\$@\""
stub "$BIN/node" <<<"exit 0"
stub "$WORK/tools/golangci-lint" <<<". '$WORK/golangci.do'"
stub "$WORK/tools/eslint" <<<". '$WORK/eslint.do'"

golangci() { # $1 = что делает run; $2 = версия
  cat > "$WORK/golangci.do" <<EOF
if [ "\$1" = version ]; then echo "golangci-lint has version ${2:-2.15.0} built with go"; exit 0; fi
echo "go" >> "$CALLS"
$1
EOF
}
eslint() { # $1 = что делает; список файлов — в CALLS, по строке на файл
  cat > "$WORK/eslint.do" <<EOF
shift
printf 'web %s\n' "\$@" >> "$CALLS"
$1
EOF
}
write() { mkdir -p "$(dirname "$REPO/$1")"; echo "${2:-x}" > "$REPO/$1"; }
commit() { git -C "$REPO" add -A; git -C "$REPO" commit -q -m "$1"; }

reset() { # репозиторий: main = origin/main с четырьмя файлами, ветка work от него; линтеры довольны
  rm -rf "$REPO"; mkdir -p "$REPO/clients/web/node_modules/.bin"; : > "$CALLS"
  ln -f "$WORK/tools/golangci-lint" "$BIN/golangci-lint"
  ln "$WORK/tools/eslint" "$REPO/clients/web/node_modules/.bin/eslint"
  git -C "$REPO" init -q; git -C "$REPO" symbolic-ref HEAD refs/heads/main
  write .gitignore node_modules; write server/a.go; write clients/web/src/a.ts; write clients/web/src/b.ts; write README.md
  commit init
  git -C "$REPO" update-ref refs/remotes/origin/main HEAD
  git -C "$REPO" switch -q -c work
  golangci "exit 0"; eslint "exit 0"
}

expect() { # $1 = код; $2 = вызовы линтеров через «|»; $3 = текст в выводе или пусто; $4 = что проверяется; $5 = вход
  local rc=0 calls out input="${5:-}"
  [[ -n "$input" ]] || input='{"stop_hook_active": false}'
  : > "$CALLS"
  # PATH — только заглушки и системные каталоги: настоящие линтеры не видны. BASH_ENV — см. cleanroom-guard.test.sh.
  env -u BASH_ENV PATH="$BIN:/usr/bin:/bin" CLAUDE_PROJECT_DIR="$REPO" BB_QUICK_LINT_TIMEOUT="${LIMIT:-20}" \
    "$BASH_BIN" "$HOOK" >"$WORK/out" 2>"$WORK/err" <<<"$input" || rc=$?
  calls=$(sort "$CALLS" | paste -sd '|' -)
  # Блокировка пишет в stderr, предупреждение — в stdout полем JSON.
  if [[ $1 -eq 2 ]]; then out=$(cat "$WORK/err"); else out=$(cat "$WORK/out" "$WORK/err"); fi
  if [[ $rc -ne $1 ]]; then echo "quick-lint: $4 — код $rc, ожидался $1" >&2; cat "$WORK/err" >&2; failed=1; fi
  if [[ "$calls" != "$2" ]]; then echo "quick-lint: $4 — вызовы «$calls», ожидались «$2»" >&2; failed=1; fi
  if [[ -z "$3" && -n "$out" ]] || [[ "$out" != *"$3"* ]]; then echo "quick-lint: $4 — вывод «$out», ожидался «$3»" >&2; failed=1; fi
  if [[ $1 -eq 0 && -n "$out" ]] && ! jq -e '.systemMessage | length > 0' <<<"$out" >/dev/null; then
    echo "quick-lint: $4 — вывод не JSON с systemMessage: $out" >&2; failed=1
  fi
}

# --- что попадает в проверку
reset; expect 0 '' '' 'нет изменений'
write README.md y; write docs/new.md; write server/README.md; expect 0 '' '' 'изменена только документация'
write server/a.go y; expect 0 'go' '' 'изменён Go-файл'
reset; write server/new.go; expect 0 'go' '' 'новый Go-файл'
reset; write clients/web/src/a.ts y; write 'clients/web/src/новый файл.tsx'
expect 0 'web src/a.ts|web src/новый файл.tsx' '' 'eslint — только изменённые и новые файлы'
reset; rm "$REPO/clients/web/src/a.ts" "$REPO/server/a.go"; expect 0 '' '' 'удалённые файлы пропускаются'
reset; git -C "$REPO" mv clients/web/src/a.ts clients/web/src/c.ts; expect 0 'web src/c.ts' '' 'переименованный файл — под новым именем'
reset; write clients/web/src/a.ts y; commit branch; expect 0 'web src/a.ts' '' 'коммит ветки'
git -C "$REPO" switch -q main; write clients/web/src/b.ts y; write server/a.go y; commit other
git -C "$REPO" update-ref refs/remotes/origin/main HEAD; git -C "$REPO" switch -q work
expect 0 'web src/a.ts' '' 'чужие изменения из main не проверяются'
git -C "$REPO" update-ref -d refs/remotes/origin/main; expect 0 '' '' 'без origin/main коммиты не проверяются'
write server/a.go z; expect 0 'go' '' 'без origin/main — незакоммиченное'
reset; git -C "$REPO" switch -q main; write server/a.go y; commit local; expect 0 '' '' 'на main коммиты не проверяются'
write clients/web/src/b.ts y; expect 0 'web src/b.ts' '' 'на main — незакоммиченное'
reset; for i in $(seq 201); do write "clients/web/src/f$i.ts"; done; expect 0 'web .' '' 'много файлов — весь клиент'

# --- ошибки линта и повторный вызов
reset; write server/a.go y; golangci 'printf "a.go:1: путь C:\\\\x, \"кавычки\"\t(funlen)\n"; exit 1'
expect 2 'go' '(funlen)' 'ошибка golangci-lint блокирует'
expect 0 'go' '(funlen)' 'повторный вызов предупреждает и не блокирует' '{"last_assistant_message":"x","stop_hook_active": true}'
expect 2 'go' '(funlen)' 'stop_hook_active в тексте ответа не считается' '{"last_assistant_message":"\"stop_hook_active\": true","stop_hook_active":false}'
write clients/web/src/a.ts y; eslint 'echo "a.ts max-lines-per-function"; exit 1'
expect 2 'go|web src/a.ts' 'max-lines-per-function' 'ошибка eslint блокирует вместе с golangci-lint'

# --- линтер не отработал: сообщение без блокировки
reset; write server/a.go y; write clients/web/src/a.ts y; rm "$BIN/golangci-lint"
expect 0 'web src/a.ts' 'нет golangci-lint' 'нет golangci-lint'
eslint 'echo "a.ts no-undef"; exit 1'; expect 2 'web src/a.ts' 'no-undef' 'нет одного линтера — ошибки другого блокируют'
ln "$WORK/tools/golangci-lint" "$BIN/golangci-lint"
golangci 'exit 0' 1.64.8; eslint 'exit 0'; expect 0 'web src/a.ts' 'нужен golangci-lint v2' 'golangci-lint v1'
golangci 'echo "config broken" >&2; exit 3'; expect 0 'go|web src/a.ts' 'config broken' 'сбой golangci-lint'
golangci 'exit 0'; eslint 'echo "eslint crashed"; exit 2'; expect 0 'go|web src/a.ts' 'eslint crashed' 'сбой eslint'
rm "$REPO/clients/web/node_modules/.bin/eslint"; expect 0 'go' 'нет eslint' 'зависимости клиента не установлены'

# --- линтер завис: по сроку и при прерывании хука он останавливается вместе с дочерними процессами
stopped() { # $1 = что проверяется: дочерний процесс заглушки (номер — в файле child) завершён
  local i child
  child=$(cat "$WORK/child" 2>/dev/null) || { echo "quick-lint: $1 — линтер не запускался" >&2; failed=1; return; }
  for ((i = 0; i < 50; i++)); do kill -0 "$child" 2>/dev/null || return 0; sleep 0.1; done
  echo "quick-lint: $1 — линтер не остановлен" >&2; failed=1; kill "$child" 2>/dev/null || true
}
reset; write server/a.go y; golangci "sleep 60 & echo \$! > '$WORK/child'; wait"
began=$SECONDS; LIMIT=4 expect 0 'go' 'не уложился в 4 с' 'срок истёк'; stopped 'срок истёк'
if ((SECONDS - began > 30)); then echo "quick-lint: срок истёк, но хук ждал $((SECONDS - began)) с" >&2; failed=1; fi
rm "$WORK/child"
env -u BASH_ENV PATH="$BIN:/usr/bin:/bin" CLAUDE_PROJECT_DIR="$REPO" "$BASH_BIN" "$HOOK" </dev/null >/dev/null 2>&1 &
hook=$!
for ((i = 0; i < 100; i++)); do [[ -s "$WORK/child" ]] && break; sleep 0.1; done
kill -TERM "$hook"; wait "$hook" || true; stopped 'хук прервали'

[[ $failed -eq 0 ]] && echo "quick-lint: тесты ok"
exit "$failed"
