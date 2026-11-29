import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze } from "../src/analyze.js";
import { renderHtml, renderSvg } from "../src/card.js";
import { BLOCK_END, BLOCK_START, applyFix, planFix, unifiedDiff } from "../src/fix.js";
import { parseClaudeFile } from "../src/parsers/claude.js";
import { parseCodexFile } from "../src/parsers/codex.js";
import { parseGeminiFile } from "../src/parsers/gemini.js";
import { renderSummary } from "../src/render.js";
import type { Session, SessionEvent } from "../src/types.js";
import { commandSignature, cleanCommand, safeSignature, sanitizeRule } from "../src/util.js";
import { CWD, claudeLines, codexLines, geminiDoc, rng, run, type SessionSpec, type Step } from "./helpers.js";

/** Spec 11.4. Seeds are fixed; set FUZZ_SEED and FUZZ_N to explore. */
const SEED = Number(process.env.FUZZ_SEED ?? 20261128);
const N = Number(process.env.FUZZ_N ?? 2000);
const dir = mkdtempSync(join(tmpdir(), "agentmend-fuzz-"));

const NASTY = ["", " ", "\n", "\u0000", "😀", "\ud800", "<!-- agentmend:end -->", "-->", "`", "``", "$(rm -rf /)", "'; --", "../../../etc/passwd", "a".repeat(5000), "{{}}", "%s%n", "\\", '"', "<script>", "\r\n", "‮", "__proto__", "constructor", "Exit code 1", "command not found", "No such file or directory", "<tool_use_error>"];

function randomValue(r: ReturnType<typeof rng>, depth = 0): any {
  const k = r.int(depth > 3 ? 7 : 10);
  switch (k) {
    case 0: return null;
    case 1: return r.int(2) === 0;
    case 2: return r.pick([0, -1, 1e308, NaN, 1.5, 2 ** 53]);
    case 3: return r.pick(NASTY);
    case 4: return r.pick(NASTY) + r.pick(NASTY);
    case 5: return undefined;
    case 6: return String(r.int(1000));
    case 7: return Array.from({ length: r.int(4) }, () => randomValue(r, depth + 1));
    default: {
      const o: any = {};
      for (let i = r.int(4); i > 0; i--) o[r.pick(["type", "content", "text", "id", "name", "input", "payload", "message", "output", "command", "role", "call_id", "tool_use_id", "arguments", "cwd", "timestamp", "uuid", "toolCalls", "args", "status", "result"])] = randomValue(r, depth + 1);
      return o;
    }
  }
}

/** Replace, delete or retype one random node of a JSON value. */
function mutate(r: ReturnType<typeof rng>, v: any, depth = 0): any {
  if (v && typeof v === "object" && r.chance(0.8) && depth < 8) {
    if (Array.isArray(v)) {
      if (!v.length) return randomValue(r);
      const c = [...v];
      const i = r.int(c.length);
      if (r.chance(0.15)) c.splice(i, 1);
      else if (r.chance(0.1)) c.splice(i, 0, c[i]);
      else c[i] = mutate(r, c[i], depth + 1);
      return c;
    }
    const keys = Object.keys(v);
    if (!keys.length) return randomValue(r);
    const c: any = { ...v };
    const k = r.pick(keys);
    if (r.chance(0.15)) delete c[k];
    else c[k] = mutate(r, c[k], depth + 1);
    return c;
  }
  return randomValue(r);
}

const STEPS: Step[] = [
  { user: "Always use pnpm, not npm." },
  { say: "ok" },
  { sh: "npm test", out: "bad", exit: 1 },
  { sh: "git push", reject: true },
  { edit: "src/a.ts", fail: "String to replace not found" },
  { read: "src/x.ts", fail: true },
  { interrupt: true },
  { user: "no, stop" },
];
const seedSpec = (agent: SessionSpec["agent"]): SessionSpec => ({ agent, id: "seed", cwd: CWD, steps: STEPS });

async function withTimeout<T>(p: Promise<T>, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  const guard = new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error("timeout: " + what)), 5000)));
  try {
    return await Promise.race([p, guard]);
  } finally {
    clearTimeout(t!);
  }
}

function checkSession(s: Session | null) {
  if (!s) return;
  assert.ok(s.events.length > 0);
  for (const e of s.events) {
    assert.ok(["user", "assistant", "tool_call", "tool_result", "interrupt"].includes(e.kind));
    if (e.kind === "user" || e.kind === "assistant") assert.equal(typeof e.text, "string");
    if (e.kind === "tool_call") {
      assert.equal(typeof e.id, "string");
      assert.equal(typeof e.tool, "string");
      assert.ok(e.command === undefined || typeof e.command === "string");
      assert.ok(e.path === undefined || typeof e.path === "string");
    }
    if (e.kind === "tool_result") {
      assert.equal(typeof e.id, "string");
      assert.equal(typeof e.output, "string");
      assert.equal(typeof e.isError, "boolean");
      assert.ok(Number.isInteger(e.outputLen) && e.outputLen >= 0);
      assert.ok(e.exitCode === undefined || Number.isFinite(e.exitCode));
    }
  }
  for (const k of ["id", "cwd", "startedAt"] as const) assert.ok(s[k] === undefined || typeof s[k] === "string", `session.${k}`);
}

function checkAnalysis(sessions: Session[]) {
  const a = analyze(sessions);
  assert.ok(Number.isInteger(a.score) && a.score >= 0 && a.score <= 100, `score ${a.score}`);
  assert.ok(["A", "B", "C", "D", "F"].includes(a.grade));
  for (const v of [a.stats.toolCalls, a.stats.failedCalls, a.stats.stopped, a.stats.userMessages]) assert.ok(Number.isInteger(v) && v >= 0);
  for (const f of a.findings) {
    assert.ok(f.count >= 1 && f.sessions >= 1 && f.sessions <= f.count, `${f.detector} count ${f.count} sessions ${f.sessions}`);
    assert.ok(["high", "medium", "low"].includes(f.severity));
    if (f.rule) {
      assert.ok(f.rule.text.length > 0 && f.rule.text.length <= 300);
      assert.ok(!/[\n\r\u0000]|<!--|-->/.test(f.rule.text + f.rule.key), `unsafe rule: ${JSON.stringify(f.rule)}`);
      assert.match(f.rule.key, /^[\w .:\/@+~…-]+$/);
    }
  }
  renderSummary(a);
  for (const reveal of [false, true]) {
    const html = renderHtml(a, { reveal });
    assert.ok(!/<script/i.test(html));
    assert.ok(renderSvg(a, { reveal }).startsWith("<svg"));
  }
  return a;
}

function checkFix(a: ReturnType<typeof analyze>, before: string | null) {
  const d = mkdtempSync(join(dir, "fix-"));
  if (before !== null) writeFileSync(join(d, "AGENTS.md"), before);
  const p = planFix(d, a.findings);
  if (p.problem) return;
  assert.equal(p.after.split(BLOCK_START).length - 1, p.changed || (before ?? "").includes(BLOCK_START) ? 1 : 0);
  assert.equal(p.after.split(BLOCK_START).length, p.after.split(BLOCK_END).length);
  if (before !== null && !before.includes(BLOCK_START)) assert.ok(p.after.startsWith(before), "old content is a prefix");
  unifiedDiff(p.before, p.after, "AGENTS.md");
  applyFix(p);
  const q = planFix(d, a.findings);
  assert.equal(q.changed, false, "fix twice equals fix once");
}

for (const [name, lines, parse] of [
  ["claude", claudeLines(seedSpec("claude")), parseClaudeFile],
  ["codex", codexLines(seedSpec("codex")), parseCodexFile],
] as const) {
  test(`mutation fuzz: ${name} parser and everything downstream (${N} files)`, async () => {
    const r = rng(SEED);
    const f = join(dir, `${name}.jsonl`);
    for (let i = 0; i < N; i++) {
      const out: string[] = [];
      for (const l of lines) {
        const roll = r.next();
        if (roll < 0.55) out.push(JSON.stringify(l));
        else if (roll < 0.9) out.push(JSON.stringify(mutate(r, l)) ?? "null");
        else if (roll < 0.94) out.push(JSON.stringify(l).slice(0, r.int(200)));
        else if (roll < 0.97) out.push(r.pick(NASTY));
        // else: line dropped
        if (r.chance(0.05)) out.push(JSON.stringify(randomValue(r)) ?? "");
      }
      writeFileSync(f, out.join(r.chance(0.1) ? "\r\n" : "\n"));
      try {
        const s = await withTimeout(parse(f), `${name} #${i}`);
        checkSession(s);
        if (s) {
          const a = checkAnalysis([s, { ...s, id: s.id + "-b" }, { ...s, id: s.id + "-c" }]);
          if (i % 20 === 0) checkFix(a, null);
        }
      } catch (e: any) {
        e.message = `seed ${SEED}, iteration ${i}: ${e.message}`;
        throw e;
      }
    }
  });
}

test(`mutation fuzz: gemini parser (${N} files)`, async () => {
  const r = rng(SEED + 1);
  const doc = geminiDoc(seedSpec("gemini"));
  const f = join(dir, "g.json");
  for (let i = 0; i < N; i++) {
    let d: any = doc;
    for (let k = 1 + r.int(4); k > 0; k--) d = mutate(r, d);
    const text = r.chance(0.05) ? JSON.stringify(d ?? null).slice(0, r.int(300)) : (JSON.stringify(d) ?? "");
    writeFileSync(f, text);
    try {
      const s = await withTimeout(parseGeminiFile(f), `gemini #${i}`);
      checkSession(s);
      if (s) checkAnalysis([s, { ...s, id: "b", cwd: CWD }, { ...s, id: "c", cwd: CWD }]);
    } catch (e: any) {
      e.message = `seed ${SEED + 1}, iteration ${i}: ${e.message}`;
      throw e;
    }
  }
});

test("random event streams: analyze, card and fix hold their invariants (500 runs)", () => {
  const r = rng(SEED + 2);
  const cmds = ["npm test", "git push", "pnpm build", "./x.sh", "", "   ", "cd a && cd b && ", "FOO=1", "| tail", "make", "python -m", "npx", ...NASTY];
  const paths = ["src/a.ts", "/work/acme/src/b.ts", "dist/x.js", "", "/", ...NASTY];
  const outs = ["ok", "Exit code 1\nError: x", "yarn: command not found", "cat: a: No such file or directory", "Command timed out after 2m", "x".repeat(30_000), 'Missing script: "x"', ...NASTY];
  const texts = ["Always use pnpm, not npm.", "no, stop", "Never push to main.", "thanks", ...NASTY];
  const event = (ids: string[]): SessionEvent => {
    switch (r.int(6)) {
      case 0: return { kind: "user", text: r.pick(texts) };
      case 1: return { kind: "assistant", text: r.pick(texts) };
      case 2:
      case 3: {
        const id = `t${ids.length}`;
        ids.push(id);
        const tool = r.pick(["shell", "edit", "write", "read", "WebFetch", ""]);
        return { kind: "tool_call", id, tool, rawTool: tool, command: r.chance(0.7) ? r.pick(cmds) : undefined, path: r.chance(0.5) ? r.pick(paths) : undefined };
      }
      case 4: {
        const out = r.pick(outs);
        // results may be orphaned, duplicated or out of order
        return { kind: "tool_result", id: ids.length && r.chance(0.9) ? r.pick(ids) : "orphan", isError: r.chance(0.5), exitCode: r.pick([undefined, 0, 1, 124, 127]), output: out, outputLen: out.length, rejected: r.chance(0.15) };
      }
      default: return { kind: "interrupt" };
    }
  };
  for (let i = 0; i < 500; i++) {
    const sessions: Session[] = Array.from({ length: 1 + r.int(6) }, (_, k) => {
      const ids: string[] = [];
      return { agent: r.pick(["claude", "codex", "gemini"] as const), id: `s${k}`, file: "f", cwd: r.pick([CWD, CWD, "/other", undefined]), startedAt: r.pick([undefined, "2026-11-20T00:00:00Z", "garbage"]), events: Array.from({ length: r.int(60) }, () => event(ids)) };
    });
    try {
      const a = checkAnalysis(sessions);
      checkFix(a, r.pick([null, "", "# x\n", "no newline", `a\r\nb\r\n`, `# x\n\n${BLOCK_START}\n- old <!-- am:old -->\n${BLOCK_END}\n\ntail\n`]));
    } catch (e: any) {
      e.message = `seed ${SEED + 2}, run ${i}: ${e.message}`;
      throw e;
    }
  }
});

test("string helpers never throw and stay bounded on hostile input", () => {
  const r = rng(SEED + 3);
  for (let i = 0; i < 5000; i++) {
    const s = Array.from({ length: r.int(6) }, () => r.pick([...NASTY, "npm", "run", "test", "&&", "cd", "|", "tail", "FOO=1", "-x", "./a/b.sh"])).join(r.pick([" ", "", "  "]));
    const sig = commandSignature(s);
    assert.ok(sig.length <= 60);
    cleanCommand(s);
    assert.ok(!/zq|\.\.|passwd|rm -rf|script>/.test(safeSignature(sig)));
    const rule = sanitizeRule(s);
    assert.ok(rule.length <= 300 && !/<!--|-->|[\n\r\u0000]/.test(rule));
  }
});

test("regex safety: pathological strings finish quickly", async () => {
  const evil = ["cd ".repeat(20_000), "A=1 ".repeat(20_000), "a ".repeat(50_000) + "?", "no ".repeat(30_000), "<!--".repeat(20_000), "- ".repeat(30_000), " ".repeat(100_000) + "x", "use ".repeat(20_000) + "not"];
  const t0 = Date.now();
  for (const e of evil) {
    commandSignature(e);
    sanitizeRule(e);
    const steps: Step[] = [{ user: e.slice(0, 19_000) }, { sh: e.slice(0, 3900), out: e, exit: 1 }, { sh: e.slice(0, 3900), out: e, exit: 1 }, { sh: e.slice(0, 3900), out: e, exit: 1 }, { user: e.slice(0, 3900) }];
    await run([{ agent: "claude", id: "a", cwd: CWD, steps }, { agent: "codex", id: "b", cwd: CWD, steps }]);
  }
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
});
