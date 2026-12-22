# Bebeberloga — инструкции для ИИ-агентов

Основной инструмент разработки — Claude Code ([ADR-0012](docs/adr/0012-ai-dev-tooling.md)), и его
context pack — [`CLAUDE.md`](CLAUDE.md). Любой другой агент работает по тому же файлу: прочитай его
целиком до начала задачи. Здесь только то, что Claude Code получает от настроек репозитория
автоматически, а другой агент — нет.

## Ограждения, которые для Claude Code задают `.claude/settings.json` и hooks

- **Не читай** `docs/PLAN.md` (рабочий документ аналитиков, контур A clean room), `.env*`, `*.pem`,
  `*.key` — ни напрямую, ни через `git show`, `git log -p`, `git diff`, `grep` по репозиторию.
- **Не открывай** сайты, документацию, клиенты и репозитории стороннего продукта, аналог которого
  строится. Работай только по `docs/` (кроме `docs/PLAN.md`), RFC и документации open-source
  библиотек ([`docs/cleanroom/POLICY.md`](docs/cleanroom/POLICY.md)).
- **Спрашивай человека** перед `ssh`, `git push` и `docker compose down`.
- **Не вливай PR и не пушь в `main`**: `gh pr merge`, merge через `gh api` и `git push` в `main`
  запрещены. PR вливает владелец на GitHub
  ([защита `main`](docs/dev/WORKFLOW.md#защита-main-и-релизных-тегов)).
- **Новая задача — новая ветка от свежего `origin/main`.** После merge ветка на GitHub удаляется;
  во влитую ветку не коммить и не пушь.
- **Actions — только по SHA**: `uses: owner/action@<40 символов> # v1.2.3`. Action по тегу
  не запустится.
- **Теги `v*` и релизы не создавай** — их выпускает владелец.
- **Запретный список** из [`docs/spec/GLOSSARY.md`](docs/spec/GLOSSARY.md): перед записью файла
  проверь его `.claude/hooks/cleanroom-guard.sh --files <файл>`; после правок — `just cleanroom`.
- **Форматирование** после записи: `gofmt`, `rustfmt`, `buf format`, `prettier` — как в
  `.claude/hooks/format.sh`.
- **Быстрый линт в конце работы**: перед тем как закончить ответ, запусти
  `.claude/hooks/quick-lint.sh </dev/null` (или `just lint-go lint-web`) и исправь найденное. Код 2 —
  есть ошибки линта; сообщение о пропуске — линтер не запустился, полную проверку сделает CI.
- **Длина функций и границы модулей** проверяет линтер
  ([правила](docs/dev/WORKFLOW.md#длина-функций-и-границы-модулей)). Не обходи их через `nolint`,
  `eslint-disable` и исключения для файлов.

## Порядок работы

Задачи — промпты из [`docs/prompts/`](docs/prompts/README.md): один промпт — одна ветка — один PR,
план до кода, тесты обязательны, состояние в `STATUS.md` модуля, в конце — независимое ревью по
[`docs/cleanroom/REVIEW-CHECKLIST.md`](docs/cleanroom/REVIEW-CHECKLIST.md). Перед коммитом —
`just check`; коммиты по Conventional Commits с `Signed-off-by` (DCO).
