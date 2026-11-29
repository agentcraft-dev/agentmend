import { test } from "node:test";
import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { analyze } from "../src/analyze.js";
import { loadSessions } from "../src/discover.js";
import { parseClaudeFile } from "../src/parsers/claude.js";
import { CWD, claudeLines, makeHome, rng, writeSession, type SessionSpec, type Step } from "./helpers.js";

/** Spec 10. Limits are generous multiples of what a laptop needs, so CI noise does not fail them. */
test("1,000 sessions / 200,000 events scan in under 10 s", async () => {
  const r = rng(5);
  const home = makeHome();
  const pool: Step[] = [
    { sh: "npm test", out: "fail", exit: 1 }, { sh: "pnpm test", out: "ok" }, { sh: "git status", out: "clean" }, { edit: "src/a.ts" }, { edit: "src/b.ts", fail: "String to replace not found" },
    { read: "src/a.ts" }, { read: "src/missing.ts", fail: true }, { say: "working" }, { sh: "git push", reject: true },
  ];
  const prompts = ["Use pnpm, not npm.", "Never push to main.", "Always add tests for new code.", "add a feature", "fix the bug in checkout", "no, stop that"];
  let events = 0;
  for (let i = 0; i < 1000; i++) {
    const steps: Step[] = [{ user: r.pick(prompts) }];
    for (let k = 0; k < 100; k++) steps.push(r.chance(0.04) ? { user: `${r.pick(prompts)} Also always check module ${r.int(500)} before editing.` } : r.pick(pool));
    const spec: SessionSpec = { agent: i % 2 ? "claude" : "codex", id: `s${i}`, cwd: `${CWD}-${i % 20}`, steps };
    writeSession(home, spec);
  }
  const t0 = performance.now();
  const { sessions } = await loadSessions(home.dirs);
  const a = analyze(sessions);
  const ms = performance.now() - t0;
  for (const s of sessions) events += s.events.length;
  assert.equal(sessions.length, 1000);
  assert.ok(events >= 180_000, `events: ${events}`);
  assert.ok(a.findings.length > 20);
  assert.ok(ms < 10_000, `scan took ${Math.round(ms)} ms`);
  console.log(`# 1,000 sessions, ${events} events: ${Math.round(ms)} ms, ${a.findings.length} findings`);
});

test("a 200 MB session file parses in bounded memory", async () => {
  const home = makeHome();
  const f = join(home.root, "huge.jsonl");
  const w = createWriteStream(f);
  const big = "x".repeat(1_000_000);
  const lines = claudeLines({ agent: "claude", id: "huge", cwd: CWD, steps: [{ sh: "cat big.log", out: big }] });
  const chunk = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  const n = 200;
  for (let i = 0; i < n; i++) {
    // unique ids per repetition so nothing is de-duplicated away
    if (!w.write(chunk.replaceAll("huge-", `h${i}-`).replaceAll("toolu_huge_", `toolu_${i}_`))) await once(w, "drain");
  }
  w.end();
  await once(w, "finish");
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  let peak = before;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 5);
  const t0 = performance.now();
  const s = (await parseClaudeFile(f))!;
  clearInterval(timer);
  const ms = performance.now() - t0;
  assert.equal(s.events.filter((e) => e.kind === "tool_result").length, n);
  assert.ok(s.events.every((e) => e.kind !== "tool_result" || (e.output.length < 9100 && e.outputLen === big.length)));
  const grew = (peak - before) / 1e6;
  assert.ok(grew < 300, `heap grew by ${Math.round(grew)} MB`);
  console.log(`# 200 MB file: ${Math.round(ms)} ms, peak heap growth ${Math.round(grew)} MB`);
});

test("D1 stays fast with thousands of distinct instructions in one project", async () => {
  const r = rng(9);
  const words = Array.from({ length: 400 }, (_, i) => `term${i}`);
  const specs: SessionSpec[] = Array.from({ length: 300 }, (_, i) => ({
    agent: "claude",
    id: `d${i}`,
    cwd: CWD,
    steps: Array.from({ length: 30 }, () => ({ user: `Always ${r.pick(words)} the ${r.pick(words)} before ${r.pick(words)} ${r.pick(words)}.` })),
  }));
  const home = makeHome();
  for (const s of specs) writeSession(home, s);
  const { sessions } = await loadSessions(home.dirs);
  const t0 = performance.now();
  analyze(sessions);
  const ms = performance.now() - t0;
  assert.ok(ms < 10_000, `took ${Math.round(ms)} ms`);
  console.log(`# 9,000 instruction sentences: ${Math.round(ms)} ms`);
});
