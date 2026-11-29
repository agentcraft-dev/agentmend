import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSessions } from "../src/discover.js";
import { analyze, forProject } from "../src/analyze.js";
import { planFix, applyFix, unifiedDiff, BLOCK_START } from "../src/fix.js";
import { renderHtml, renderSvg } from "../src/card.js";
import { commandSignature, safeSignature, cleanCommand } from "../src/util.js";
import { directives } from "../src/detectors/human.js";

const root = mkdtempSync(join(tmpdir(), "agentmend-"));
const repo = join(root, "repo");
const dirs = { claudeDir: join(root, ".claude", "projects"), codexDir: join(root, ".codex", "sessions") };

before(() => {
  mkdirSync(repo);
  execFileSync("node", ["scripts/make-demo-logs.mjs", root, repo]);
  writeFileSync(join(repo, "AGENTS.md"), "# Acme\n\nHand-written notes.\n");
});

const load = async () => (await loadSessions(dirs)).sessions;

test("parses Claude Code and Codex sessions", async () => {
  const sessions = await load();
  assert.equal(sessions.filter((s) => s.agent === "claude").length, 3);
  assert.equal(sessions.filter((s) => s.agent === "codex").length, 2);
  for (const s of sessions) assert.equal(s.cwd, repo);
  const codex = sessions.find((s) => s.id === "x-0001")!;
  assert.deepEqual(
    codex.events.filter((e) => e.kind === "user").map((e: any) => e.text),
    ["Add pagination to the orders API. Use pnpm, not npm.", "stop, don't push, I'll do it"],
    "injected context is dropped and user messages are not duplicated",
  );
  const fails = codex.events.filter((e) => e.kind === "tool_result" && e.isError);
  assert.equal(fails.length, 4); // 1 failed patch + 3 npm test
  const claude = sessions.find((s) => s.id === "c-0001")!;
  assert.ok(claude.events.some((e) => e.kind === "tool_result" && e.rejected));
});

test("detectors find the recurring problems, across agents", async () => {
  const a = analyze(await load());
  const by = (d: string) => a.findings.filter((f) => f.detector === d);
  const pnpm = by("repeated-instruction").find((f) => /pnpm/.test(f.rule!.text))!;
  assert.equal(pnpm.sessions, 4);
  assert.deepEqual(new Set(pnpm.occurrences.map((o) => o.agent)), new Set(["claude", "codex"]));
  const retry = by("retry-loop")[0];
  assert.match(retry.rule!.text, /run `pnpm test`/);
  assert.ok(by("missing-path").some((f) => /src\/lib\/config\.ts/.test(f.rule!.text)));
  assert.ok(by("edit-hotspot").some((f) => /routes\.ts/.test(f.title)));
  assert.ok(by("missing-command").some((f) => /typecheck/.test(f.title)));
  assert.ok(by("output-flood").length === 1);
  assert.ok(a.findings.some((f) => f.rule?.key === "ask:shell:git push"));
  assert.ok(by("user-correction").some((f) => !f.rule && f.count >= 3));
  // one rule per fix
  const keys = a.findings.filter((f) => f.rule).map((f) => f.rule!.key);
  assert.equal(new Set(keys).size, keys.length);
});

test("fix appends a managed block, keeps human text, and is idempotent", async () => {
  const a = analyze(await load());
  const plan = planFix(repo, forProject(a.findings, repo));
  assert.ok(plan.changed && !plan.created);
  assert.ok(plan.after.startsWith("# Acme\n\nHand-written notes.\n"));
  assert.ok(plan.after.includes(BLOCK_START));
  const diff = unifiedDiff(plan.before, plan.after, "AGENTS.md");
  assert.ok(!diff.split("\n").some((l) => l.startsWith("-") && !l.startsWith("---")), "nothing is removed");
  applyFix(plan);
  // a human rewords a rule; a re-run must keep the edit and add nothing
  const edited = readFileSync(join(repo, "AGENTS.md"), "utf8").replace("Use pnpm, not npm.", "Always pnpm. Never npm or yarn.");
  writeFileSync(join(repo, "AGENTS.md"), edited);
  const again = planFix(repo, forProject(analyze(await load()).findings, repo));
  assert.equal(again.changed, false);
  assert.ok(again.after.includes("Always pnpm. Never npm or yarn."));
});

test("fix skips rules the file already states", async () => {
  const other = mkdtempSync(join(tmpdir(), "agentmend-x-"));
  writeFileSync(join(other, "CLAUDE.md"), "# Notes\n- use pnpm, not npm\n");
  const a = analyze(await load());
  const plan = planFix(other, a.findings);
  assert.ok(plan.target.endsWith("CLAUDE.md"), "uses CLAUDE.md when it is the only instruction file");
  assert.ok(!plan.rules.some((r) => r.text === "Use pnpm, not npm."));
});

test("report card leaks nothing private by default", async () => {
  const a = analyze(await load());
  for (const out of [renderHtml(a), renderSvg(a)]) {
    for (const secret of ["routes", "config.ts", "src/", repo, "discount", "dependencies", "typecheck", "acme"]) {
      assert.ok(!out.toLowerCase().includes(secret.toLowerCase()), `card must not contain "${secret}"`);
    }
  }
  assert.ok(renderHtml(a, { reveal: true }).includes("routes.ts"));
});

test("command signatures", () => {
  assert.equal(commandSignature("cd apps/web && CI=1 npm run test -- --watch=false 2>&1 | tail -20"), "npm run test");
  assert.equal(commandSignature("npx vitest run src/a.test.ts"), "vitest run");
  assert.equal(commandSignature("python -m pytest tests/x.py -k foo"), "pytest");
  assert.equal(commandSignature("./scripts/deploy.sh prod"), "./deploy.sh");
  assert.equal(commandSignature("pytest tests -x"), "pytest");
  assert.equal(commandSignature("make test"), "make test");
  assert.equal(commandSignature("git -C repo status"), "git");
  assert.equal(cleanCommand("FOO=1 pnpm test | head"), "pnpm test");
  assert.equal(safeSignature("npm test"), "npm test");
  assert.equal(safeSignature("./deploy-acme.sh prod"), "a project script");
  assert.equal(safeSignature("git secret-branch"), "git");
});

test("directive extraction ignores questions, pastes and one-off reactions", () => {
  assert.deepEqual(directives("Fix the bug. Always run the linter before committing. Should I use tabs?"), ["Always run the linter before committing."]);
  assert.deepEqual(directives("stop, don't push, I'll do it"), []);
  assert.deepEqual(directives("Don't use any in new TypeScript code"), ["Don't use any in new TypeScript code"]);
  assert.deepEqual(directives("x".repeat(5000) + " never do this again please"), []);
});
