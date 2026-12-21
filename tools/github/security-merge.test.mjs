// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { findScope, goProxyUrl, parseUpdate, parseVersion, refusals } from "./security-merge.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-21T12:00:00Z");
const REPO = "owner/repo";

const message = (name, from, to) => `chore(deps): bump ${name} in /server

Bumps [${name}](https://example.org/${name}) from ${from} to ${to}.
- [Commits](https://example.org/${name}/compare/v${from}...v${to})

---
updated-dependencies:
- dependency-name: ${name.startsWith("@") ? `"${name}"` : name}
  dependency-version: ${to}
  dependency-type: indirect
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const TWO_DEPENDENCIES = `chore(deps): bump glob and @electron/asar

Updates \`glob\` from 13.0.7 to 14.0.9

Updates \`@electron/asar\` from 4.3.1 to 4.3.4

---
updated-dependencies:
- dependency-name: "@electron/asar"
  dependency-version: 4.3.4
  dependency-type: indirect
- dependency-name: glob
  dependency-version: 14.0.9
  dependency-type: indirect
...`;

/** PR, который подходит по всем правилам; change правит копию перед проверкой. */
function check(change = () => {}) {
  const input = {
    repo: REPO,
    now: NOW,
    published: NOW - 10 * DAY,
    pr: {
      user: { login: "dependabot[bot]", type: "Bot" },
      state: "open",
      draft: false,
      mergeable: true,
      base: { ref: "main" },
      head: { sha: "abc", repo: { full_name: REPO } },
      body: "Bumps example.org/lib",
      commits: 1,
      changed_files: 2,
      created_at: new Date(NOW - 5 * DAY).toISOString(),
    },
    commits: [
      {
        sha: "abc",
        author: { login: "dependabot[bot]" },
        commit: {
          message: message("example.org/lib", "1.20.0", "1.20.2"),
          verification: { verified: true },
        },
      },
    ],
    files: [
      { filename: "server/go.mod", status: "modified" },
      { filename: "server/go.sum", status: "modified" },
    ],
    alerts: [
      {
        state: "open",
        dependency: {
          package: { ecosystem: "go", name: "example.org/lib" },
          manifest_path: "server/go.mod",
        },
        security_vulnerability: {
          severity: "high",
          first_patched_version: { identifier: "1.20.2" },
        },
      },
    ],
    checks: [{ name: "ci-ok", status: "completed", conclusion: "success", app: { id: 15368 } }],
  };
  change(input);
  return refusals(input);
}

test("исправление high и critical в server/ и clients/web/ вливается", () => {
  assert.deepEqual(check(), []);
  assert.deepEqual(
    check((i) => {
      i.alerts[0].security_vulnerability.severity = "critical";
      i.alerts[0].dependency.package = { ecosystem: "npm", name: "@scope/lib" };
      i.alerts[0].dependency.manifest_path = "clients/web/pnpm-lock.yaml";
      i.commits[0].commit.message = message("@scope/lib", "1.20.0", "1.21.0");
      i.files = [{ filename: "clients/web/pnpm-lock.yaml", status: "modified" }];
      i.pr.changed_files = 1;
    }),
    [],
  );
});

const refused = {
  "PR от человека": [(i) => (i.pr.user.login = "someone"), /не Dependabot/],
  "черновик": [(i) => (i.pr.draft = true), /черновике/],
  "другая базовая ветка": [(i) => (i.pr.base.ref = "release"), /не в main/],
  "ветка из форка": [(i) => (i.pr.head.repo.full_name = "fork/repo"), /не из этого/],
  "форк удалён": [(i) => (i.pr.head.repo = null), /не из этого/],
  "конфликт": [(i) => (i.pr.mergeable = false), /конфликт/],
  "новый издатель": [(i) => (i.pr.body = "<summary>Maintainer changes</summary>"), /издатель/],
  "скрипт установки": [(i) => (i.pr.body = "<summary>Install script changes</summary>"), /скрипт/],
  "добавлен второй коммит": [
    (i) => {
      i.commits.push({ ...i.commits[0], sha: "def", author: { login: "someone" } });
      i.pr.commits = 2;
      i.pr.head.sha = "def";
    },
    /не один коммит/,
  ],
  "коммит другого автора": [(i) => (i.commits[0].author = null), /не от Dependabot/],
  "подпись не проверена": [(i) => (i.commits[0].commit.verification.verified = false), /подписи/],
  "вершина ветки сменилась": [(i) => (i.pr.head.sha = "new"), /не один коммит/],
  "файл спайка": [(i) => (i.files[1].filename = "spikes/04-mls-ds/ds/go.mod"), /вне разрешённого/],
  "код сервера": [(i) => (i.files[1].filename = "server/cmd/main.go"), /вне разрешённого/],
  "workflow": [(i) => (i.files[1].filename = ".github/workflows/ci.yml"), /вне разрешённого/],
  "список файлов неполный": [(i) => (i.pr.changed_files = 3), /вне разрешённого/],
  "несколько зависимостей": [(i) => (i.commits[0].commit.message = TWO_DEPENDENCIES), /не одна/],
  "мажорное обновление": [
    (i) => (i.commits[0].commit.message = message("example.org/lib", "1.20.0", "2.0.0")),
    /мажорное/,
  ],
  "понижение версии": [
    (i) => (i.commits[0].commit.message = message("example.org/lib", "1.21.0", "1.20.2")),
    /не повышается/,
  ],
  "предварительная версия": [
    (i) => (i.commits[0].commit.message = message("example.org/lib", "1.20.0", "1.21.0-rc.1")),
    /предварительная/,
  ],
  "уязвимость medium": [
    (i) => (i.alerts[0].security_vulnerability.severity = "medium"),
    /не закрывает/,
  ],
  "уведомление о другом пакете": [
    (i) => (i.alerts[0].dependency.package.name = "example.org/other"),
    /не закрывает/,
  ],
  "уведомление о том же пакете в спайке": [
    (i) => (i.alerts[0].dependency.manifest_path = "spikes/04-mls-ds/ds/go.mod"),
    /не закрывает/,
  ],
  "версия ниже исправленной": [
    (i) => (i.alerts[0].security_vulnerability.first_patched_version.identifier = "1.20.3"),
    /не закрывает/,
  ],
  "исправленной версии нет": [
    (i) => (i.alerts[0].security_vulnerability.first_patched_version = null),
    /не закрывает/,
  ],
  "уведомлений нет": [(i) => (i.alerts = []), /не закрывает/],
  "версия вышла вчера": [(i) => (i.published = NOW - DAY), /не прошло/],
  "дата выхода неизвестна": [(i) => (i.published = NaN), /не прошло/],
  "PR открыт вчера": [
    (i) => (i.pr.created_at = new Date(NOW - DAY).toISOString()),
    /не прошло/,
  ],
  "ci-ok ещё идёт": [
    (i) => Object.assign(i.checks[0], { status: "in_progress", conclusion: null }),
    /ci-ok/,
  ],
  "ci-ok упал": [(i) => (i.checks[0].conclusion = "failure"), /ci-ok/],
  "ci-ok не запускался": [(i) => (i.checks = []), /ci-ok/],
  "ci-ok от чужого приложения": [(i) => (i.checks[0].app.id = 1), /ci-ok/],
};

for (const [name, [change, reason]] of Object.entries(refused)) {
  test(`остаётся владельцу: ${name}`, () => {
    const reasons = check(change);
    assert.ok(
      reasons.some((r) => reason.test(r)),
      `ожидалась причина ${reason}, получено: ${JSON.stringify(reasons)}`,
    );
  });
}

test("разбор версий, коммита и файлов", () => {
  assert.deepEqual(parseVersion("v1.20.2"), [1, 20, 2]);
  assert.equal(parseVersion("1.20"), null);
  assert.equal(parseVersion(undefined), null);
  assert.deepEqual(parseUpdate(message("@scope/lib", "1.0.0", "1.0.10")), {
    name: "@scope/lib",
    from: "1.0.0",
    to: "1.0.10",
  });
  assert.equal(parseUpdate("chore: что-то другое"), null);
  assert.equal(findScope([]), null);
  assert.equal(findScope([{ filename: "server/go.mod", status: "removed" }]), null);
  assert.equal(
    findScope([
      { filename: "server/go.mod", status: "modified" },
      { filename: "clients/web/package.json", status: "modified" },
    ]),
    null,
  );
  assert.equal(
    goProxyUrl("github.com/Azure/lib", "1.2.3"),
    "https://proxy.golang.org/github.com/!azure/lib/@v/v1.2.3.info",
  );
});
