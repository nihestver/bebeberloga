#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Bebeberloga contributors
# SPDX-License-Identifier: Apache-2.0
#
# Удалённая половина стенда на тест-сервере, в проекте стенда агента (bb-agent).
#   scripts/vps.sh up          LiveKit и DS
#   scripts/vps.sh up-turn     то же и coturn: TURN по TLS на 17881/tcp
#   scripts/vps.sh down        остановить
#   scripts/vps.sh run <сценарий>   прогон с этой машины через сервер
# Сигналинг идёт без TLS: ключ доступа виден в сети, поэтому источники в стенде только синтетические.
# Ключи и пароли — случайные на каждый запуск, лежат в out/ (не под git).
# shellcheck disable=SC2089,SC2090 # S2_ICE — JSON, кавычки в нём нужны
set -euo pipefail

cd "$(dirname "$0")/.."
host="${S2_SSH:-bb-claude}"
dir="src/s2-livekit-e2ee"
vars="out/vps.env"

case "${1:-}" in
  up | up-turn)
    [ -f bin/s2-mls.linux-amd64.node ] || { echo "нет сборки под Linux: just addon-linux"; exit 1; }
    mkdir -p out
    umask 077
    node_dir="$(ssh "$host" 'ls -d ~/.local/share/mise/installs/node/22.*.* | tail -1')"
    ssh "$host" 'bash -s' <<'REMOTE'
set -euo pipefail
v=1.13.11
mkdir -p ~/src/s2-livekit-bin && cd ~/src/s2-livekit-bin
[ -x livekit-server ] && exit 0
# сумма записана здесь: взятая рядом с файлом подмену не покажет
sum=1e9ee90ca301e1842b2887fc77cb122759756a9c8aeb4334ee91de3325ec43fb
base="https://github.com/livekit/livekit/releases/download/v$v"
curl -fsSLO "$base/livekit_${v}_linux_amd64.tar.gz"
echo "$sum  livekit_${v}_linux_amd64.tar.gz" | sha256sum -c -
tar -xzf "livekit_${v}_linux_amd64.tar.gz" livekit-server
REMOTE
    owner="$(ssh "$host" 'echo "$(id -u):$(id -g)"')"
    ip="$(ssh "$host" "ip -4 route get 192.0.2.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p'")"
    tcp=17881
    [ "$1" = up-turn ] && tcp=17882 # 17881 занимает coturn; 17882 снаружи закрыт
    {
      echo "S2_NODE_IP=$ip"
      echo "S2_NODE_DIR=$node_dir"
      echo "S2_OWNER=$owner"
      echo "S2_RTC_TCP=$tcp"
      echo "S2_API_KEY=s2$(openssl rand -hex 6)"
      echo "S2_API_SECRET=$(openssl rand -hex 32)"
      echo "S2_DS_KEY=$(openssl rand -hex 16)"
      echo "S2_TURN_PASSWORD=$(openssl rand -hex 16)"
    } > "$vars"
    tmp="$(mktemp -d)"
    trap 'rm -r "$tmp"' EXIT
    mkdir -p "$tmp/bin" "$tmp/dist" "$tmp/node_modules" "$tmp/turn"
    cp -R dist/node dist/shared "$tmp/dist/"
    cp -R node_modules/ws "$tmp/node_modules/"
    cp bin/s2-mls.linux-amd64.node "$tmp/bin/s2-mls.node"
    cp deploy/compose.yml "$vars" "$tmp/"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 \
      -subj "/CN=$ip" -addext "subjectAltName=IP:$ip" \
      -keyout "$tmp/turn/cert-private" -out "$tmp/turn/cert.crt" 2>/dev/null
    cp "$tmp/turn/cert.crt" out/turn.crt
    # пароль — в файле, а не в аргументах процесса: их видят все пользователи сервера
    password="$(sed -n 's/^S2_TURN_PASSWORD=//p' "$vars")"
    printf 'lt-cred-mech\nrealm=s2\nuser=s2:%s\n' "$password" > "$tmp/turn/turn.conf"
    # права 600 и 700 остаются: контейнеры работают от владельца этих файлов
    rsync -a --delete "$tmp/" "$host:$dir/"
    profile=""
    [ "$1" = up-turn ] && profile="--profile turn"
    # shellcheck disable=SC2029 # переменные подставляются здесь намеренно
    ssh "$host" "cd $dir && docker compose --env-file vps.env $profile up -d --force-recreate --remove-orphans --quiet-pull && docker compose --env-file vps.env $profile ps --format '{{.Service}} {{.Status}}'"
    ;;
  down)
    # shellcheck disable=SC2029
    ssh "$host" "cd $dir && docker compose --env-file vps.env --profile turn down --remove-orphans"
    ;;
  run)
    shift
    set -a
    # shellcheck disable=SC1090
    . "./$vars"
    set +a
    export S2_REMOTE="ws://$S2_NODE_IP:18080"
    if grep -q '^S2_RTC_TCP=17882' "$vars"; then # стенд поднят с TURN
      S2_TURN_CERT="$PWD/out/turn.crt"
      S2_ICE_TLS="[{\"urls\":\"turns:$S2_NODE_IP:17881?transport=tcp\",\"username\":\"s2\",\"credential\":\"$S2_TURN_PASSWORD\"}]"
      S2_ICE_UDP="[{\"urls\":\"turn:$S2_NODE_IP:13478?transport=udp\",\"username\":\"s2\",\"credential\":\"$S2_TURN_PASSWORD\"}]"
      export S2_TURN_CERT S2_ICE_TLS S2_ICE_UDP
    fi
    node dist/node/run.js "$@"
    ;;
  *)
    sed -n '5,12p' "$0"
    exit 1
    ;;
esac
