import { test, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BLOCK_START } from "../src/fix.js";
import { makeHome, writeSession, type Home, type Step } from "./helpers.js";

/** The built CLI: what users actually run. `npm test` builds first. */
const CLI = resolve("dist/cli.js");
let home: Home;
let repo: string;

function cli(args: string[], opts: { cwd?: string; home?: Home | null } = {}) {
  const h = opts.home === undefined ? home : opts.home;
  const r = spawnSync(process.execPath, [CLI, ...(h ? h.cliArgs : []), ...args], {
    cwd: opts.cwd ?? repo,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: undefined, HOME: h?.root ?? "/nonexistent", CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" } as any,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

before(() => {
  home = makeHome();
  repo = join(home.root, "repo");
  mkdirSync(repo);
  const steps: Step[] = [
    { user: "Use pnpm, not npm. Add the feature." },
    { sh: "npm test", out: "ERR", exit: 1 }, { sh: "npm test", out: "ERR", exit: 1 }, { sh: "npm test", out: "ERR", exit: 1 }, { sh: "pnpm test", out: "ok" },
    { sh: "git push", reject: true },
    { edit: "src/secret-module.ts", fail: "String to replace not found" },
  ];
  for (const [i, agent] of (["claude", "codex", "gemini", "claude"] as const).entries()) writeSession(home, { agent, id: `e${i}`, cwd: repo, steps });
  writeFileSync(join(repo, "AGENTS.md"), "# Repo\n");
});

test("--help and --version", () => {
  const h = cli(["--help"], { home: null });
  assert.equal(h.code, 0);
  for (const w of ["scan", "fix", "card", "doctor", "--since", "--check", "--reveal"]) assert.ok(h.out.includes(w), w);
  assert.match(cli(["--version"], { home: null }).out, /^\d+\.\d+\.\d+\n$/);
});

test("usage errors exit 2 with a hint", () => {
  for (const args of [["nope"], ["--bogus"], ["--agent", "cursor"], ["--since", "soon"], ["--limit", "0"], ["fix", "--max", "x"], ["scan", "extra"]]) {
    const r = cli(args);
    assert.equal(r.code, 2, args.join(" ") + " → " + r.err);
    assert.match(r.err, /agentmend: .+\n.*--help/);
    assert.equal(r.out, "");
  }
});

test("no sessions: exit 1 and say where we looked", () => {
  const empty = makeHome();
  const r = cli([], { home: empty });
  assert.equal(r.code, 1);
  assert.match(r.err, /No agent sessions found/);
  assert.ok(r.err.includes(empty.dirs.claudeDir));
  assert.equal(cli(["fix"], { cwd: makeHome().root }).code, 1, "fix outside any known project");
});

test("scan: human and JSON output", () => {
  const r = cli([]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /4 sessions \(Claude Code 2, Codex 1, Gemini CLI 1\)/);
  assert.match(r.out, /Use pnpm, not npm\./);
  assert.ok(!/\x1b\[/.test(r.out), "NO_COLOR is honoured");
  const j = JSON.parse(cli(["--json"]).out);
  assert.equal(j.stats.sessions, 4);
  assert.ok(Array.isArray(j.findings) && j.findings.length >= 3);
  assert.equal(JSON.parse(cli(["--json", "--agent", "codex"]).out).stats.sessions, 1);
});

test("fix: dry run, --check, --write, then idempotent", () => {
  const dry = cli(["fix"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /\+\+\+ b\/AGENTS\.md/);
  assert.match(dry.out, /Dry run/);
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), "# Repo\n", "a dry run writes nothing");

  const check = cli(["fix", "--check"]);
  assert.equal(check.code, 1);
  assert.match(check.out, /new rules? for AGENTS\.md/);

  const j = JSON.parse(cli(["fix", "--json"]).out);
  assert.ok(j.changed && j.rules.length >= 3 && j.diff.includes("@@"));

  const w = cli(["fix", "--write"]);
  assert.equal(w.code, 0, w.err);
  const file = readFileSync(join(repo, "AGENTS.md"), "utf8");
  assert.ok(file.startsWith("# Repo\n") && file.includes(BLOCK_START));
  assert.match(file, /To run the tests, run `pnpm test`/);
  assert.match(file, /Ask before running `git push`/);

  assert.equal(cli(["fix", "--check"]).code, 0);
  assert.match(cli(["fix"]).out, /Nothing new to add/);
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), file);
});

test("fix: --project from elsewhere, --target, and damaged markers", () => {
  const r = cli(["fix", "--project", repo, "--target", "CLAUDE.md"], { cwd: home.root });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\+\+\+ b\/CLAUDE\.md/);
  writeFileSync(join(repo, "BROKEN.md"), `${BLOCK_START}\nno end\n`);
  const b = cli(["fix", "--target", "BROKEN.md", "--write"]);
  assert.equal(b.code, 1);
  assert.match(b.err, /markers .* are damaged/);
  assert.equal(readFileSync(join(repo, "BROKEN.md"), "utf8"), `${BLOCK_START}\nno end\n`);
});

test("card: writes redacted HTML and SVG; --reveal adds detail", () => {
  const out = join(home.root, "out", "card.html");
  mkdirSync(join(home.root, "out"));
  const r = cli(["card", "--out", out]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Redacted/);
  const html = readFileSync(out, "utf8");
  const svg = readFileSync(out.replace(".html", ".svg"), "utf8");
  for (const s of [html, svg]) assert.ok(!s.includes("secret-module") && !s.includes(repo) && !s.includes("Add the feature"));
  assert.match(svg, /^<svg [^>]*width="1200" height="630"/);
  const rv = cli(["card", "--out", out, "--reveal"]);
  assert.match(rv.out, /Check before sharing/);
  assert.ok(readFileSync(out, "utf8").includes("secret-module"));
});

test("doctor: counts, unknown types, and no log content", () => {
  const dir = join(home.dirs.codexDir, "2026", "11", "21");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rollout-odd.jsonl"), ['{"type":"brand_new","payload":{"text":"PRIVATE-PAYLOAD"}}', "not json PRIVATE-LINE", '{"type":"event_msg","payload":{"type":"user_message","message":"PRIVATE-PROMPT"}}'].join("\n"));
  const r = cli(["doctor"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Claude Code/);
  assert.match(r.out, /brand_new ×1/);
  assert.match(r.out, /1 invalid/);
  assert.ok(!/PRIVATE|pnpm|secret-module|Add the feature/.test(r.out), "doctor prints no log content");
  const j = JSON.parse(cli(["doctor", "--json"]).out);
  assert.equal(j.agents.length, 3);
  assert.deepEqual(j.agents.find((a: any) => a.agent === "codex").unknownRecordTypes, { brand_new: 1 });
  assert.equal(cli(["doctor"], { home: makeHome() }).code, 0, "doctor works with nothing to read");
});

test("default locations come from HOME, CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
  const h = makeHome();
  writeSession(h, { agent: "claude", id: "d", cwd: repo, steps: [{ user: "hi" }, { sh: "ls", out: "x" }] });
  const r = spawnSync(process.execPath, [CLI, "doctor", "--json", "--since", "all"], { cwd: repo, encoding: "utf8", env: { ...process.env, HOME: h.root, USERPROFILE: h.root, CLAUDE_CONFIG_DIR: "", CODEX_HOME: join(h.root, "custom-codex") } });
  const j = JSON.parse(r.stdout);
  assert.equal(j.agents[0].sessions, 1);
  assert.equal(j.agents[1].dir, join(h.root, "custom-codex", "sessions"));
  assert.ok(!existsSync(join(h.root, "agentmend-card.html")));
});

test("brief: prints to stdout, or to --out, and changes nothing", () => {
  const before = readFileSync(join(repo, "AGENTS.md"), "utf8");
  const r = cli(["brief"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^# agentmend brief for repo\n/);
  assert.match(r.out, /## Your task/);
  assert.match(r.out, /User said: “Use pnpm, not npm\.”/);
  const out = join(home.root, "brief.md");
  const w = cli(["brief", "--out", out]);
  assert.equal(w.code, 0);
  assert.equal(w.out, "");
  assert.equal(readFileSync(out, "utf8"), r.out);
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), before);
  assert.equal(cli(["brief"], { cwd: makeHome().root }).code, 1);
});
