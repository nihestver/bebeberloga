// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
//
// Автослияние PR Dependabot, которые закрывают уязвимость уровня high или critical.
// Правила и настройка — docs/dev/WORKFLOW.md, «Автослияние исправлений уязвимостей».
//
//   node tools/github/security-merge.mjs            показать решение по каждому PR, ничего не меняя
//   node tools/github/security-merge.mjs --merge    влить один подходящий PR (только из workflow)
//
// Любое сомнение — отказ: PR остаётся владельцу. Обязательную проверку ci-ok скрипт не заменяет,
// её независимо от него требует ruleset «main: история и CI».
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DAY = 24 * 60 * 60 * 1000;
export const COOLDOWN_DAYS = 3;
const BOT = "dependabot[bot]";
const GITHUB_ACTIONS_APP_ID = 15368;

// Каталоги, где автослияние разрешено: файлы, которые может менять PR, и экосистема уведомления.
// spikes/, .github/ и будущие крейты с криптографией не перечислены намеренно — их вливает владелец.
const SCOPES = [
  { ecosystem: "go", files: ["server/go.mod", "server/go.sum"] },
  { ecosystem: "npm", files: ["clients/web/package.json", "clients/web/pnpm-lock.yaml"] },
];

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** Версия X.Y.Z числами; null — предварительная или нестандартная, такие сравнивать не берёмся. */
export function parseVersion(text) {
  const match = VERSION.exec(text ?? "");
  return match ? match.slice(1).map(Number) : null;
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** Что обновляет коммит Dependabot: { name, from, to } или null, если зависимость не одна или формат незнаком. */
export function parseUpdate(message) {
  const names = [...message.matchAll(/^- dependency-name: "?([^"\s]+)"?\s*$/gm)];
  const versions = [...message.matchAll(/^ {2}dependency-version: "?([^"\s]+)"?\s*$/gm)];
  const ranges = [...message.matchAll(/^Bumps .* from (\S+) to (\S+?)\.?$/gm)];
  if (names.length !== 1 || versions.length !== 1 || ranges.length !== 1) return null;
  const [, from, to] = ranges[0];
  return to === versions[0][1] ? { name: names[0][1], from, to } : null;
}

/** Каталог из SCOPES, которому принадлежат все изменённые файлы. */
export function findScope(files) {
  if (files.length === 0) return null;
  return (
    SCOPES.find((scope) =>
      files.every((file) => file.status === "modified" && scope.files.includes(file.filename)),
    ) ?? null
  );
}

/**
 * Причины не вливать PR автоматически; пустой список — можно вливать.
 * published — время выхода версии в реестре (мс) или null, если его узнать не удалось.
 */
export function refusals({ pr, commits, files, alerts, checks, published, now, repo }) {
  const reasons = [];
  const need = (ok, reason) => {
    if (!ok) reasons.push(reason);
  };

  need(pr.user.login === BOT && pr.user.type === "Bot", "автор PR — не Dependabot");
  need(pr.state === "open" && !pr.draft, "PR закрыт или в черновике");
  need(pr.base.ref === "main", "PR не в main");
  need(pr.head.repo?.full_name === repo, "ветка не из этого репозитория");
  need(pr.mergeable !== false, "конфликт с main");
  need(
    !/maintainer changes|install script changes/i.test(pr.body ?? ""),
    "у пакета сменился издатель или появился скрипт установки",
  );

  need(
    commits.length === 1 && pr.commits === 1 && commits[0].sha === pr.head.sha,
    "в PR не один коммит",
  );
  need(
    commits.every((c) => c.author?.login === BOT && c.commit.verification.verified),
    "есть коммит не от Dependabot или без проверенной подписи",
  );

  const scope = files.length === pr.changed_files ? findScope(files) : null;
  need(scope, "изменены файлы вне разрешённого списка");

  const update = commits.length === 1 ? parseUpdate(commits[0].commit.message) : null;
  need(update, "обновляется не одна зависимость или формат коммита незнаком");
  if (scope && update) {
    const from = parseVersion(update.from);
    const to = parseVersion(update.to);
    if (from && to) {
      need(compare(to, from) > 0, "версия не повышается");
      need(to[0] === from[0], "мажорное обновление");
      need(
        alerts.some((alert) => {
          const patched = parseVersion(alert.security_vulnerability.first_patched_version?.identifier);
          return (
            alert.state === "open" &&
            ["high", "critical"].includes(alert.security_vulnerability.severity) &&
            alert.dependency.package.ecosystem === scope.ecosystem &&
            alert.dependency.package.name === update.name &&
            scope.files.includes(alert.dependency.manifest_path) &&
            patched !== null &&
            compare(to, patched) >= 0
          );
        }),
        "не закрывает открытую уязвимость уровня high или critical",
      );
    } else {
      reasons.push("предварительная или нестандартная версия");
    }
  }

  // Возраст PR проверяется вместе с датой из реестра: у модулей Go это дата коммита, её задаёт автор.
  const old = (time) => Number.isFinite(time) && now - time >= COOLDOWN_DAYS * DAY;
  need(
    old(published) && old(Date.parse(pr.created_at)),
    `с выхода версии или открытия PR не прошло ${COOLDOWN_DAYS} дня`,
  );

  const ci = checks.filter((c) => c.name === "ci-ok" && c.app?.id === GITHUB_ACTIONS_APP_ID);
  need(
    ci.length > 0 && ci.every((c) => c.status === "completed" && c.conclusion === "success"),
    "ci-ok не зелёный",
  );
  return reasons;
}

/** Адрес, по которому модуль Go отдаёт прокси: заглавная буква пишется как «!» и строчная. */
export function goProxyUrl(name, version) {
  const escaped = name.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);
  return `https://proxy.golang.org/${escaped}/@v/v${version}.info`;
}

async function publishedAt(ecosystem, { name, to }) {
  const url =
    ecosystem === "go"
      ? goProxyUrl(name, to)
      : `https://registry.npmjs.org/${name.replace("/", "%2F")}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const data = await response.json();
  return Date.parse(ecosystem === "go" ? data.Time : data.time?.[to]);
}

function gh(...args) {
  const out = execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

const list = (path) => gh("--paginate", "--slurp", `${path}${path.includes("?") ? "&" : "?"}per_page=100`).flat();

async function main() {
  const live = process.argv.includes("--merge");
  const repo = process.env.GITHUB_REPOSITORY ?? gh("repos/{owner}/{repo}").full_name;
  const api = `repos/${repo}`;
  const report = (line) => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
  };

  const alerts = list(`${api}/dependabot/alerts?state=open`);
  const candidates = list(`${api}/pulls?state=open&base=main`)
    .filter((pr) => pr.user.login === BOT)
    .sort((a, b) => a.number - b.number);
  if (candidates.length === 0) report("Открытых PR Dependabot нет");

  let merged = false;
  for (const { number } of candidates) {
    const pr = gh(`${api}/pulls/${number}`);
    const commits = list(`${api}/pulls/${number}/commits`);
    const files = list(`${api}/pulls/${number}/files`);
    const checks = gh(`${api}/commits/${pr.head.sha}/check-runs?check_name=ci-ok&per_page=100`).check_runs;
    const evaluate = (published) =>
      refusals({ pr, commits, files, alerts, checks, published, now: Date.now(), repo });

    // Реестр спрашиваем, только если остальное подошло: 0 — «вышла давно».
    let reasons = evaluate(0);
    if (reasons.length === 0) {
      const update = parseUpdate(commits[0].commit.message);
      reasons = evaluate(await publishedAt(findScope(files).ecosystem, update));
    }

    if (reasons.length > 0) {
      report(`PR ${number}: оставлен владельцу — ${reasons.join("; ")}`);
    } else if (!live) {
      report(`PR ${number}: подходит для автослияния`);
    } else if (merged) {
      // Второй PR проверен на main без первого: пусть подождёт следующего запуска.
      report(`PR ${number}: подходит, вольётся в следующий запуск`);
    } else {
      // sha: если в ветку успели добавить коммит, GitHub откажет
      gh("-X", "PUT", `${api}/pulls/${number}/merge`, "-f", "merge_method=squash", "-f", `sha=${pr.head.sha}`);
      merged = true;
      report(`PR ${number}: влит`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
