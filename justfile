# Единая точка входа для команд: их одинаково запускают разработчик, Claude Code и CI.
# Рецепты для модулей, которых ещё нет, помечены как заглушки и появятся вместе с модулями.
# Список рецептов с описаниями — `just help`: описание — последняя строка комментария над рецептом, раздел — [group].

set shell := ["bash", "-euo", "pipefail", "-c"]

# Windows: рецепты выполняет bash из Git for Windows. Если он запущен не через свою обёртку (Git\bin\bash.exe),
# каталоги Windows стоят в PATH раньше утилит Git, и вместо sort и find запускаются одноимённые программы из
# System32. Файл из BASH_ENV выполняется при старте каждого неинтерактивного bash и ставит /usr/bin в начало PATH.
# На macOS и Linux рецепты получают прежнее значение BASH_ENV, а если оно не задано — пустую строку: для bash это
# то же, что отсутствие переменной. Обратные косые черты в пути заменены: bash раскрывает значение BASH_ENV.
export BASH_ENV := if os_family() == "windows" { replace(justfile_directory(), "\\", "/") / "tools/dev/posix-path.sh" } else { env("BASH_ENV", "") }

# без аргументов — то же, что just check
[group('проверки')]
default: check

# --- проверки ---------------------------------------------------------------

# все проверки перед PR: линтеры и тесты
[group('проверки')]
check: lint test

# все линтеры: clean room, OpenAPI, shell, Go, Rust, web, proto, Compose
[group('проверки')]
lint: cleanroom openapi lint-sh lint-go lint-rust lint-web lint-proto lint-deploy

# все тесты: Go, Rust, web, развёртывание, правила автослияния, хуки
[group('проверки')]
test: test-go test-rust test-web test-deploy test-github test-hooks

# clean-room фильтр (запретный список) и его тесты, лицензионные заголовки REUSE и реестр ассетов по всему репозиторию
[group('проверки')]
cleanroom: attribution
    .claude/hooks/cleanroom-guard.test.sh
    .claude/hooks/cleanroom-guard.sh --all
    @if command -v reuse >/dev/null; then reuse lint -q && echo "reuse: ok"; else echo "skip: reuse не установлен (brew install reuse); в CI проверяется"; fi

# каждый файл-ассет (изображение, иконка, шрифт, звук) — строка в ATTRIBUTION.md с автором, источником и лицензией
[group('проверки')]
attribution:
    tools/check-attribution.sh

# shellcheck по всем *.sh в репозитории
[group('проверки')]
lint-sh:
    @if command -v shellcheck >/dev/null; then git ls-files -z '*.sh' | xargs -0 shellcheck -S warning && echo "shellcheck: ok"; else echo "skip: shellcheck не установлен (brew install shellcheck); в CI проверяется"; fi

# golangci-lint по серверу (server/)
[group('проверки')]
lint-go:
    @if [ -f server/go.mod ]; then cd server && golangci-lint run ./...; else echo "skip: server/go.mod ещё нет"; fi

# cargo fmt --check и clippy -D warnings по Rust-workspace
[group('проверки')]
lint-rust:
    @if [ -f Cargo.toml ]; then cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings; else echo "skip: Cargo.toml ещё нет"; fi

# eslint, prettier и проверка типов веб-клиента (clients/web)
[group('проверки')]
lint-web:
    @if [ -f clients/web/package.json ]; then cd clients/web && pnpm lint && pnpm typecheck; else echo "skip: clients/web/package.json ещё нет"; fi

# buf breaking сравнивает с main только когда там уже есть .proto (иначе buf падает на пустом модуле)
# buf lint, формат и несовместимые изменения Protobuf-схем (proto/)
[group('проверки')]
lint-proto:
    @if [ -d proto ]; then buf lint && buf format -d --exit-code && if git ls-tree -r --name-only main -- proto | grep -q '\.proto$'; then buf breaking --against '.git#branch=main'; else echo "skip: в main ещё нет proto/, buf breaking пропущен"; fi; else echo "skip: proto/ ещё нет"; fi

# Без запуска: схема, подстановка переменных и слияние оверлеев; пароли хранилищ обязаны быть без умолчаний.
# Compose-файлы собираются во всех вариантах (основной, dev, стенд агента).
# проверить конфигурацию Compose без запуска контейнеров
[group('проверки')]
[script("bash")]
lint-deploy:
    set -euo pipefail
    if ! docker compose version >/dev/null 2>&1; then echo "skip: docker compose не установлен; в CI проверяется"; exit 0; fi
    export POSTGRES_PASSWORD=lint VALKEY_PASSWORD=lint NATS_PASSWORD=lint BB_DOMAIN=lint.invalid
    base="docker compose --env-file /dev/null -f deploy/compose/docker-compose.yml"
    $base config -q
    $base -f deploy/compose/compose.dev.yml config -q
    $base -f deploy/compose/compose.agent.yml config -q
    $base -f deploy/compose/compose.behind-proxy.yml config -q
    for var in POSTGRES_PASSWORD VALKEY_PASSWORD NATS_PASSWORD BB_DOMAIN; do
      if env -u "$var" $base config -q 2>/dev/null; then echo "compose: без $var конфигурация не должна собираться"; exit 1; fi
    done
    echo "compose: ok"

# лицензии: заголовки REUSE и зависимости Rust, Go и npm по списку из LICENSING.md
[group('проверки')]
lint-licenses:
    reuse lint
    @if [ -f Cargo.toml ]; then cargo deny check; fi
    # собственный модуль под корневым LICENSE (AGPL), go-licenses ищет файл только до server/go.mod — исключаем
    # список разрешённых лицензий — LICENSING.md (GPL/LGPL только через ADR, сюда не входят)
    @if [ -f server/go.mod ]; then cd server && go-licenses check --ignore github.com/nihestver/bebeberloga/server --allowed_licenses=MIT,BSD-2-Clause,BSD-3-Clause,0BSD,Apache-2.0,ISC,MPL-2.0,Zlib,Unlicense,CC0-1.0,Unicode-3.0,OFL-1.1 ./...; fi
    # npm: лицензии всех зависимостей клиента по тому же списку (clients/web/scripts/check-licenses.mjs)
    @if [ -f clients/web/package.json ]; then cd clients/web && pnpm check-licenses; fi

# Детектору гонок нужен cgo, а cgo — компилятор C. На машине с Windows без него (CGO_ENABLED=0) тесты идут без -race
# с явным сообщением; гонки проверяются на Linux и macOS. В остальных случаях -race обязателен.
# Windows определяется по GOHOSTOS — ОС машины, а не цели сборки: GOOS=windows на Linux -race не отключает.
# тесты сервера: go test -race; интеграционным (testcontainers) нужен Docker
[group('проверки')]
test-go:
    @if [ -f server/go.mod ]; then cd server && if [ "$(go env GOHOSTOS)" = windows ] && [ "$(go env CGO_ENABLED)" != 1 ]; then echo "test-go: Windows без cgo — тесты без -race; гонки проверяются на Linux и macOS"; go test ./...; else go test -race ./...; fi; else echo "skip: server/go.mod ещё нет"; fi

# сервер собирается под обе платформы образа (linux/amd64 и linux/arm64) — без Docker, для job go в CI
[group('проверки')]
build-cross:
    @if [ -f server/go.mod ]; then cd server && for arch in amd64 arm64; do CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -o /dev/null ./cmd/bebeberloga-server && echo "linux/$arch: ok"; done; else echo "skip: server/go.mod ещё нет"; fi

# тесты Rust-workspace: cargo test
[group('проверки')]
test-rust:
    @if [ -f Cargo.toml ]; then cargo test --workspace; else echo "skip: Cargo.toml ещё нет"; fi

# тесты веб-клиента: vitest
[group('проверки')]
test-web:
    @if [ -f clients/web/package.json ]; then cd clients/web && pnpm test; else echo "skip: clients/web/package.json ещё нет"; fi

# init-env.sh: пароли вписаны и случайны, файл закрыт от чужих, существующий .env не перезаписывается,
# а docker-compose.yml собирается с одним лишь созданным .env (в .env.example есть все обязательные переменные)
# На Windows права файла не проверяются: bash из Git for Windows не отражает chmod; на macOS и Linux проверка обязательна.
# тесты init-env.sh, сборки Compose с созданным .env и повторов скачивания образов
[group('проверки')]
[script("bash")]
test-deploy:
    set -euo pipefail
    tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
    fail() { echo "init-env: $*"; exit 1; }
    cp deploy/compose/init-env.sh deploy/compose/.env.example "$tmp/"
    "$tmp/init-env.sh" >/dev/null
    [ "$(grep -cE '^[A-Z_]+_PASSWORD=[0-9a-f]{48}$' "$tmp/.env")" = 3 ] || fail "ожидались три пароля по 48 шестнадцатеричных символов"
    [ "$(grep -E '_PASSWORD=' "$tmp/.env" | grep -v '^#' | cut -d= -f2 | sort -u | wc -l | tr -d ' ')" = 3 ] || fail "пароли должны различаться"
    case "${OSTYPE:-}" in
      msys* | cygwin*) echo "skip: права .env не проверяются — bash в Windows не отражает chmod; на macOS и Linux проверка обязательна" ;;
      *) [ "$(ls -l "$tmp/.env" | cut -c1-10)" = "-rw-------" ] || fail ".env должен быть доступен только владельцу" ;;
    esac
    before="$(cksum < "$tmp/.env")"
    if "$tmp/init-env.sh" >/dev/null 2>&1; then fail "повторный запуск должен завершиться ошибкой"; fi
    "$tmp/init-env.sh" --if-missing || fail "--if-missing при существующем .env должен завершиться успешно"
    [ "$(cksum < "$tmp/.env")" = "$before" ] || fail "существующий .env изменён"
    [ -z "$(find "$tmp" -name '.env.*' ! -name .env.example)" ] || fail "остался временный файл"
    if docker compose version >/dev/null 2>&1; then
      env -u POSTGRES_PASSWORD -u VALKEY_PASSWORD -u NATS_PASSWORD -u BB_DOMAIN \
        docker compose --env-file "$tmp/.env" -f deploy/compose/docker-compose.yml config -q \
        || fail "docker-compose.yml не собирается с .env из .env.example"
    else
      echo "skip: docker compose не установлен — сборка конфигурации с созданным .env не проверена; в CI проверяется"
    fi
    tools/deploy/pull-retry.test.sh
    echo "init-env: ok"

# правила автослияния исправлений уязвимостей (tools/github/); сеть и доступ к GitHub не нужны
[group('проверки')]
test-github:
    node --test tools/github/security-merge.test.mjs

# Тест cleanroom-guard.sh — в рецепте cleanroom. Линтеры здесь — заглушки, репозиторий — временный.
# тест хука быстрого линта (.claude/hooks/quick-lint.sh); нужны git и jq
[group('проверки')]
test-hooks:
    .claude/hooks/quick-lint.test.sh

# --- локальная среда --------------------------------------------------------

compose := "docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/compose.dev.yml"

# хранилища для локальной разработки; .env со случайными паролями создаётся при первом запуске
[group('локальная среда')]
dev-up:
    deploy/compose/init-env.sh --if-missing
    {{compose}} up -d --wait

# остановить хранилища локальной разработки
[group('локальная среда')]
dev-down:
    {{compose}} down

# журналы хранилищ локальной разработки: just dev-logs postgres
[group('локальная среда')]
dev-logs svc="":
    {{compose}} logs --tail=200 -f {{svc}}

# Go-сервер с hot reload против хранилищ из `just dev-up`: адреса и пароли — из deploy/compose/.env
[group('локальная среда')]
[script("bash")]
dev-server:
    set -euo pipefail
    # без `set -a`: переменные развёртывания (BB_DOMAIN, BB_MEM_*) тоже начинаются с BB_ и серверу не передаются
    . deploy/compose/.env
    export BB_DATABASE_URL="postgres://bebeberloga:${POSTGRES_PASSWORD}@127.0.0.1:${BB_DEV_POSTGRES_PORT:-5432}/bebeberloga?sslmode=disable"
    export BB_VALKEY_URL="redis://:${VALKEY_PASSWORD}@127.0.0.1:${BB_DEV_VALKEY_PORT:-6379}/0"
    export BB_NATS_URL="nats://bebeberloga:${NATS_PASSWORD}@127.0.0.1:${BB_DEV_NATS_PORT:-4222}"
    cd server && air

# веб-клиент в режиме разработки (Vite)
[group('локальная среда')]
dev-web:
    cd clients/web && pnpm dev

# desktop-клиент (Electron) в режиме разработки
[group('локальная среда')]
dev-desktop:
    cd clients/desktop && pnpm dev

# Storybook дизайн-системы (clients/web/src/ui): http://localhost:6006
[group('локальная среда')]
storybook:
    cd clients/web && pnpm storybook

# --- образ и стек из рабочего дерева ----------------------------------------

# версия сборки из рабочего дерева: dev-<ревизия>[-dirty]; без git (копия на стенде агента) — dev-unknown
tree_version := `rev="$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"; if [ "$rev" != unknown ] && ! git diff --quiet HEAD 2>/dev/null; then rev="$rev-dirty"; fi; echo "dev-$rev"`

# образ сервера из рабочего дерева; платформа по умолчанию — своя, для проверки кросс-сборки: just image t linux/arm64
[group('образ и стек')]
image tag="bebeberloga/server:dev" platform="":
    docker build -f server/Dockerfile {{ if platform != "" { "--platform " + platform } else { "" } }} --build-arg VERSION={{tree_version}} -t {{tag}} .

# собрать образ, поднять весь стек с оверлеем стенда агента, прогнать smoke-тесты через Caddy и убрать за собой
[group('образ и стек')]
[script("bash")]
compose-smoke port="18089":
    set -euo pipefail
    deploy/compose/init-env.sh --if-missing
    export BB_AGENT_HTTP_PUBLISH=127.0.0.1:{{port}} BB_AGENT_SERVER_IMAGE=bb-smoke/server:local BB_VERSION={{tree_version}}
    c="docker compose -p bb-smoke -f deploy/compose/docker-compose.yml -f deploy/compose/compose.agent.yml"
    trap '$c down -v --remove-orphans' EXIT
    $c up -d --build --wait || { $c ps -a; $c logs --tail=50; exit 1; }
    hurl --test --retry 10 --retry-interval 3000 --variable base_url=http://127.0.0.1:{{port}} tools/api/smoke/*.hurl \
      || { $c logs --tail=50 server caddy; exit 1; }
    # «канарейка» журналов (T71): адрес клиента, User-Agent и путь запроса не оседают в журналах
    tools/deploy/log-canary.sh http://127.0.0.1:{{port}} $c

# --- кодогенерация ----------------------------------------------------------

# buf generate → sqlc → oapi-codegen (go tool) → дизайн-токены (design/tokens → clients/web/src/ui/tokens.*);
# результат коммитится, CI проверяет свежесть (gen-check; токены — ещё и тестом в test-web)
# перегенерировать код из контрактов: Protobuf, sqlc, OpenAPI, дизайн-токены
[group('кодогенерация')]
gen:
    @if [ -d proto ]; then buf generate; fi
    @if [ -f server/sqlc.yaml ]; then cd server && sqlc generate; else echo "skip: server/sqlc.yaml ещё нет"; fi
    @if [ -f server/go.mod ] && [ -f docs/protocol/openapi.yaml ]; then cd server && go generate ./...; fi
    @if [ -f clients/web/package.json ]; then cd clients/web && pnpm run --if-present gen; fi

# сгенерированный код не отстал от контракта (ADR-0017 п. 5)
[group('кодогенерация')]
gen-check: gen
    @if git status --porcelain -- server/gen clients/web/src/gen clients/web/src/ui/tokens.css clients/web/src/ui/tokens.ts | grep .; then echo "сгенерированный код отстал от контракта: закоммить файлы выше (just gen)"; exit 1; fi

# контракт REST — docs/protocol/openapi.yaml (пишется руками, код генерируется из него)
# линтер контракта REST
[group('кодогенерация')]
openapi:
    @if [ -f docs/protocol/openapi.yaml ]; then npx --yes @redocly/cli@1 lint docs/protocol/openapi.yaml; else echo "skip: docs/protocol/openapi.yaml ещё нет (B1)"; fi

# --- тест-сервер (ssh-алиас bb-test из ~/.ssh/config) ----------------------

# Compose-файл и Caddyfile берутся из git-ревизии (по умолчанию — свежий origin/main), а не из рабочего
# дерева; .env на сервере не трогается. Тот же рецепт вызывает deploy-test.yml (с ревизией коммита).
# Caddyfile смонтирован в контейнер файлом: Compose не замечает, что он изменился, и контейнер видит
# старый. Поэтому после up файл в контейнере сверяется с файлом на диске, и caddy пересоздаётся при различии.
# Образы скачиваются с повторами (tools/deploy/pull-retry.sh): связь сервера с GHCR иногда рвётся.
# выкатить тест-стенд: файлы Compose из ревизии git и свежий образ сервера из GHCR
[group('тест-стенд')]
deploy-test ref="origin/main":
    @if [ {{quote(ref)}} = origin/main ]; then git fetch -q origin main; fi
    git archive {{quote(ref)}} deploy/compose/docker-compose.yml deploy/compose/Caddyfile | ssh bb-test 'tar -x -C ~/bebeberloga --strip-components=2 -f -'
    ssh bb-test 'cd ~/bebeberloga && bash -s' < tools/deploy/pull-retry.sh
    ssh bb-test 'cd ~/bebeberloga && docker compose up -d --remove-orphans --wait && { [ "$(docker compose exec -T caddy cat /etc/caddy/Caddyfile 2>/dev/null | cksum)" = "$(cksum < Caddyfile)" ] || docker compose up -d --no-deps --force-recreate --wait caddy; } && docker compose ps'

# smoke-тесты REST; повторы — на время, пока сервер и Caddy поднимаются после выкатки
[group('тест-стенд')]
smoke-test base_url=env_var_or_default("BB_TEST_URL", "https://test.bebeberloga.org"):
    hurl --test --retry 10 --retry-interval 3000 --variable base_url={{base_url}} tools/api/smoke/*.hurl

# Журнал запросов сервер пишет в файлы по дням в томе server-logs (7 суток или 50 МБ), а в журнал
# контейнера — только строку запуска и фатальные ошибки; для server рецепт показывает и то и другое.
# журналы сервиса тест-стенда: just test-logs caddy
[group('тест-стенд')]
test-logs svc="server" lines="200":
    ssh bb-test "cd ~/bebeberloga && docker compose logs --tail={{lines}} {{svc}} && if [ {{svc}} = server ]; then docker compose exec -T server bebeberloga-server logs --tail {{lines}} || true; fi"

# --- стенд агента (ssh-алиас bb-claude; настройка — tools/dev/setup-agent-access.sh) ---
# Рабочее дерево (вместе с незакоммиченными правками) копируется в ~/src/bebeberloga пользователя
# claude на тест-сервере; тесты и Compose-проект bb-agent запускаются на его железе.
# Тест-стенд bb-test (пользователь deploy) эти рецепты не трогают — он обновляется только из CI.

agent_host := "bb-claude"
agent_dir := "~/src/bebeberloga"
agent_mise := "~/.local/bin/mise"
agent_compose := "docker compose -p bb-agent -f deploy/compose/docker-compose.yml -f deploy/compose/compose.agent.yml"

# скопировать рабочее дерево на сервер: без .git, секретов, сборок и docs/PLAN.md
[group('стенд агента')]
remote-sync:
    rsync -az --delete --exclude-from=tools/dev/remote-sync.exclude ./ {{agent_host}}:src/bebeberloga/

# установить на сервере тулчейны из mise.toml (первый раз — долго)
[group('стенд агента')]
remote-setup: remote-sync
    ssh {{agent_host}} 'cd {{agent_dir}} && {{agent_mise}} trust -q && {{agent_mise}} install'

# железо и окружение сервера
[group('стенд агента')]
remote-check:
    ssh {{agent_host}} 'uname -srm; echo "cpu: $(nproc)"; free -h | sed -n 2,3p; df -h ~ | tail -1; docker info >/dev/null 2>&1 && echo "docker: ok ($(docker version --format "{{{{.Server.Version}}")), compose $(docker compose version --short 2>/dev/null || echo нет), buildx $(docker buildx version 2>/dev/null | cut -d" " -f2 || echo нет)" || echo "docker: нет доступа"; {{agent_mise}} --version'

# запустить рецепт этого justfile на сервере: just remote test-go, just remote test-rust
[group('стенд агента')]
remote recipe="test": remote-sync
    ssh {{agent_host}} 'cd {{agent_dir}} && {{agent_mise}} trust -q && {{agent_mise}} exec -- just {{recipe}}'

# Образ сервера собирается на сервере из копии дерева; .env со случайными паролями создаётся там же
# при первом запуске и на Mac не копируется. Изменённый Caddyfile применяется пересозданием caddy (см. deploy-test).
# поднять стенд агента (Compose-проект bb-agent) на сервере
[group('стенд агента')]
remote-up: remote-sync
    ssh {{agent_host}} 'cd {{agent_dir}} && deploy/compose/init-env.sh --if-missing && export BB_VERSION={{tree_version}} && { {{agent_compose}} up -d --build --remove-orphans --wait || { {{agent_compose}} ps -a; exit 1; }; } && { [ "$({{agent_compose}} exec -T caddy cat /etc/caddy/Caddyfile 2>/dev/null | cksum)" = "$(cksum < deploy/compose/Caddyfile)" ] || {{agent_compose}} up -d --no-deps --force-recreate --wait caddy; } && {{agent_compose}} ps'

# состояние контейнеров стенда агента
[group('стенд агента')]
remote-ps:
    ssh {{agent_host}} 'cd {{agent_dir}} && {{agent_compose}} ps'

# Для server — журнал контейнера (строка запуска, фатальные ошибки) и журнал запросов из тома server-logs.
# журналы сервиса стенда агента: just remote-logs caddy
[group('стенд агента')]
remote-logs svc="server" lines="200":
    ssh {{agent_host}} 'cd {{agent_dir}} && {{agent_compose}} logs --tail={{lines}} {{svc}} && if [ {{svc}} = server ]; then {{agent_compose}} exec -T server bebeberloga-server logs --tail {{lines}} || true; fi'

# остановить стенд агента; тома с данными сохраняются
[group('стенд агента')]
remote-down:
    ssh {{agent_host}} 'cd {{agent_dir}} && {{agent_compose}} down'

# --- сервис -----------------------------------------------------------------

# показать все рецепты с описаниями, по разделам
[group('сервис')]
help:
    @{{quote(just_executable())}} --justfile {{quote(justfile())}} --list --unsorted --list-heading $'Рецепты (запуск: just <рецепт> [аргументы]):\n'

# установить git-хуки lefthook
[group('сервис')]
hooks:
    lefthook install

# показать, что уже есть в репозитории
[group('сервис')]
tree:
    git ls-files | sed 's|/[^/]*$||' | sort -u
