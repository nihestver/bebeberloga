#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bebeberloga contributors
# SPDX-License-Identifier: Apache-2.0
#
# Тесты pull-retry.sh: вместо docker — заглушка, сеть и Docker не нужны.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/pull-retry.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "pull-retry: $*"; cat "$tmp/log"; exit 1; }

# Заглушка: первые FAILS вызовов завершаются ошибкой (или зависают при HANG=1), следующие — успешно.
mkdir "$tmp/bin"
cat > "$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
[ "$*" = "compose pull" ] || exit 64
echo x >> "$CALLS"
cat >/dev/null
if [ "$(wc -l < "$CALLS")" -le "$FAILS" ]; then
  if [ "${HANG:-0}" = 1 ]; then exec sleep 30; fi
  exit 18
fi
STUB
chmod +x "$tmp/bin/docker"

have_timeout=1
if ! command -v timeout >/dev/null; then
  have_timeout=0
  printf '#!/usr/bin/env bash\nshift 3\nexec "$@"\n' > "$tmp/bin/timeout"
  chmod +x "$tmp/bin/timeout"
fi

# run <сколько вызовов не удаётся> <ожидаемый код> <ожидаемое число вызовов>; скрипт подаётся в bash -s, как по SSH
run() {
  local status=0 calls
  : > "$tmp/calls"
  PATH="$tmp/bin:$PATH" CALLS="$tmp/calls" FAILS="$1" BB_PULL_ATTEMPTS=3 BB_PULL_PAUSE=0 \
    bash -s < "$script" > "$tmp/log" 2>&1 || status=$?
  calls="$(wc -l < "$tmp/calls" | tr -d ' ')"
  [ "$status" = "$2" ] || fail "сбоев $1: код $status, ожидался $2"
  [ "$calls" = "$3" ] || fail "сбоев $1: вызовов $calls, ожидалось $3"
}

run 0 0 1
run 2 0 3
run 9 1 3

if [ "$have_timeout" = 1 ]; then
  HANG=1 BB_PULL_TIMEOUT=1 run 1 0 2
  grep -q "не уложилась" "$tmp/log" || fail "нет сообщения о зависшей попытке"
else
  echo "skip: нет timeout — зависшая попытка не проверена; в CI проверяется"
fi
echo "pull-retry: ok"
