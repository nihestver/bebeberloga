#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bebeberloga contributors
# SPDX-License-Identifier: Apache-2.0
#
# Тесты режима hook (PreToolUse) у cleanroom-guard.sh: пути macOS/Linux и Windows, отказ без jq.
# Запуск: just cleanroom или сам файл. Слова из запретного списка здесь — входные данные теста.
set -euo pipefail

HOOK="$(cd "$(dirname "$0")" && pwd)/cleanroom-guard.sh"
BASH_BIN="$(command -v bash)"
failed=0
# Git Bash на Windows подменяет аргументы вида /home/… путями C:/Program Files/Git/… — тесту нужны они как есть.
export MSYS2_ARG_CONV_EXCL='*'

expect() { # $1 = ожидаемый код; $2 = корень; $3 = путь; $4 = содержимое; $5 = что проверяется
  local rc=0
  jq -nc --arg p "$3" --arg c "$4" '{tool_input: {file_path: $p, content: $c}}' \
    | CLAUDE_PROJECT_DIR="$2" "$BASH_BIN" "$HOOK" 2>/dev/null || rc=$?
  if [[ $rc -ne $1 ]]; then echo "cleanroom-guard: $5 — код $rc, ожидался $1 ($3)" >&2; failed=1; fi
}

T1='discord'
T2='type Guild struct{}'

# Одни и те же случаи для каждого вида корня и разделителя.
suite() { # $1 = корень; $2 = корень в пути файла; $3 = разделитель; $4 = название
  local s="$3"
  expect 2 "$1" "$2${s}server${s}internal${s}tmp.go" "$T2" "$4: уровень 2 в коде"
  expect 2 "$1" "$2${s}docs${s}spec${s}FEATURES.md" "$T1" "$4: уровень 1 в документации"
  expect 0 "$1" "$2${s}docs${s}spec${s}FEATURES.md" "$T2" "$4: уровень 2 в документации разрешён"
  expect 0 "$1" "$2${s}docs${s}spec${s}GLOSSARY.md" "$T1" "$4: запретный список — исключение"
  expect 0 "$1" "$2${s}clients${s}web${s}src${s}locales${s}en.json" "$T2" "$4: уровень 2 в локализации разрешён"
  expect 0 "$1" "$2${s}server${s}internal${s}tmp.go" 'type Community struct{}' "$4: чистый файл"
  expect 0 "$1" "$2-other${s}server${s}tmp.go" "$T1" "$4: соседний каталог — вне репозитория"
}

suite '/home/u/repo' '/home/u/repo' '/' 'unix'
suite 'C:\Users\u\repo' 'C:\Users\u\repo' '\' 'windows, корень с \'
suite 'C:/Users/u/repo' 'C:\Users\u\repo' '\' 'windows, корень с /'
suite '/c/Users/u/repo' 'C:\Users\u\repo' '\' 'windows, корень от Git Bash'
suite 'C:\Users\u\repo' 'c:\users\U\repo' '\' 'windows, другой регистр'
suite 'C:/Users/u/repo' 'C:/Users/u/repo' '/' 'windows, путь с /'

# Без jq запись должна блокироваться, а не проходить без проверки.
empty="$(mktemp -d)"; trap 'rm -rf "$empty"' EXIT
cat_bin="$(command -v cat)"
printf '#!%s\nexec "%s" "$@"\n' "$BASH_BIN" "$cat_bin" > "$empty/cat"; chmod +x "$empty/cat"
rc=0
# BASH_ENV снимается: на Windows рецепты just через него возвращают /usr/bin в PATH.
echo '{}' | env -u BASH_ENV CLAUDE_PROJECT_DIR=/home/u/repo PATH="$empty" "$BASH_BIN" "$HOOK" 2>/dev/null || rc=$?
if [[ $rc -ne 2 ]]; then echo "cleanroom-guard: без jq — код $rc, ожидался 2" >&2; failed=1; fi

[[ $failed -eq 0 ]] && echo "cleanroom-guard: тесты ok"
exit "$failed"
