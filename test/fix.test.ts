import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCK_END, BLOCK_START, applyFix, planFix, unifiedDiff } from "../src/fix.js";
import type { Finding } from "../src/types.js";
import { rng } from "./helpers.js";

const repo = (files: Record<string, string> = {}) => {
  const d = mkdtempSync(join(tmpdir(), "agentmend-fix-"));
  for (const [k, v] of Object.entries(files)) writeFileSync(join(d, k), v);
  return d;
};
const F = (key: string, text: string, over: Partial<Finding> = {}): Finding => ({
  detector: "t", title: text, safeTitle: "x", severity: "medium", count: 4, sessions: 2, occurrences: [], evidence: [], rule: { key, text }, ...over,
});
const rules = [F("a", "Use pnpm."), F("b", "Ask before running `git push`."), F("c", "Never edit `dist/x.js`.")];
const read = (d: string, f = "AGENTS.md") => readFileSync(join(d, f), "utf8");

test("target: AGENTS.md, else CLAUDE.md, else a new AGENTS.md; --target wins", () => {
  assert.ok(planFix(repo({ "AGENTS.md": "", "CLAUDE.md": "" }), rules).target.endsWith("AGENTS.md"));
  assert.ok(planFix(repo({ "CLAUDE.md": "" }), rules).target.endsWith("CLAUDE.md"));
  const p = planFix(repo(), rules);
  assert.ok(p.target.endsWith("AGENTS.md") && p.created);
  assert.ok(planFix(repo({ "AGENTS.md": "" }), rules, { target: "docs.md" }).target.endsWith("docs.md"));
});

test("a new file gets a title and the block; planning alone writes nothing", () => {
  const d = repo();
  const p = planFix(d, rules);
  assert.equal(existsSync(join(d, "AGENTS.md")), false);
  applyFix(p);
  const out = read(d);
  assert.ok(out.startsWith("# AGENTS.md\n\n" + BLOCK_START));
  assert.ok(out.endsWith(BLOCK_END + "\n"));
  assert.equal(out.match(/<!-- am:/g)!.length, 3);
});

for (const [name, before] of [
  ["ends with newline", "# Notes\n\nKeep it short.\n"],
  ["no trailing newline", "# Notes\n\nKeep it short."],
  ["empty file", ""],
  ["CRLF", "# Notes\r\n\r\nKeep it short.\r\n"],
  ["trailing blank lines", "# Notes\n\n\n\n"],
] as const) {
  test(`existing text is kept byte for byte (${name})`, () => {
    const d = repo({ "AGENTS.md": before });
    const p = planFix(d, rules);
    assert.ok(p.after.startsWith(before), "the old content is a prefix of the new content");
    applyFix(p);
    if (before.includes("\r\n")) assert.ok(!/[^\r]\n/.test(read(d)), "line endings stay CRLF");
    const again = planFix(d, rules);
    assert.equal(again.changed, false, "second run is a no-op");
  });
}

test("new rules are appended inside the existing block; nothing else moves", () => {
  const d = repo({ "AGENTS.md": "top\n" });
  applyFix(planFix(d, rules.slice(0, 1)));
  writeFileSync(join(d, "AGENTS.md"), read(d) + "\n## After\nhuman text below the block\n");
  const before = read(d);
  const p = planFix(d, rules);
  assert.deepEqual(p.rules.map((r) => r.key), ["b", "c"]);
  const removed = unifiedDiff(before, p.after, "AGENTS.md").split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"));
  assert.deepEqual(removed, []);
  assert.ok(p.after.endsWith("\n## After\nhuman text below the block\n"));
  assert.ok(p.after.indexOf("am:c") < p.after.indexOf(BLOCK_END));
});

test("human edits inside the block win: reworded, deleted-with-key-kept, free text", () => {
  const d = repo({ "AGENTS.md": "x\n" });
  applyFix(planFix(d, rules));
  const edited = read(d)
    .replace("- Use pnpm. <!-- am:a -->", "- pnpm only, never npm or yarn! <!-- am:a -->\n\nA note a human wrote in the block.")
    .replace("- Ask before running `git push`. <!-- am:b -->", "<!-- am:b -->");
  writeFileSync(join(d, "AGENTS.md"), edited);
  const p = planFix(d, rules);
  assert.equal(p.changed, false);
  // a brand-new rule still lands, and the human's lines survive
  const q = planFix(d, [...rules, F("d", "New one.")]);
  assert.deepEqual(q.rules.map((r) => r.key), ["d"]);
  for (const keep of ["pnpm only, never npm or yarn!", "A note a human wrote in the block.", "<!-- am:b -->"]) assert.ok(q.after.includes(keep));
  assert.ok(!q.after.includes("Ask before running `git push`"), "a suppressed rule does not come back");
});

test("a rule deleted together with its key comes back (that is how to un-suppress)", () => {
  const d = repo({ "AGENTS.md": "x\n" });
  applyFix(planFix(d, rules));
  writeFileSync(join(d, "AGENTS.md"), read(d).replace("- Use pnpm. <!-- am:a -->\n", ""));
  assert.deepEqual(planFix(d, rules).rules.map((r) => r.key), ["a"]);
});

test("selection: no rule, duplicate key, low one-off, already stated, --max", () => {
  const d = repo({ "AGENTS.md": "# Rules\n- we USE PNPM here\n" });
  const p = planFix(d, [
    F("a", "Use pnpm."),
    F("b", "Rule b."),
    F("b", "Rule b again."),
    { ...F("n", "x"), rule: undefined },
    F("low", "Low one-off.", { severity: "low", sessions: 1 }),
    F("low2", "Low but repeated.", { severity: "low", sessions: 2 }),
  ]);
  assert.deepEqual(p.rules.map((r) => r.key), ["b", "low2"]);
  assert.equal(p.skipped, 2);
  const many = Array.from({ length: 30 }, (_, i) => F(`k${i}`, `Rule number ${i}.`));
  const e = repo();
  applyFix(planFix(e, many.slice(0, 10), { max: 12 }));
  const q = planFix(e, many, { max: 12 });
  assert.deepEqual(q.rules.map((r) => r.key), ["k10", "k11"], "existing bullets count toward the cap");
  applyFix(q);
  assert.equal(planFix(e, many, { max: 12 }).changed, false);
});

test("the start-files bullet is refreshed unless a human reworded it", () => {
  const d = repo({ "AGENTS.md": "x\n" });
  const sf = (list: string) => F("start-files", `Key files, read these first: ${list}.`);
  applyFix(planFix(d, [sf("`a.ts`, `b.ts`")]));
  const p = planFix(d, [sf("`a.ts`, `c.ts`")]);
  assert.ok(p.changed && p.after.includes("`c.ts`") && !p.after.includes("`b.ts`"));
  assert.equal(p.after.match(/am:start-files/g)!.length, 1);
  applyFix(p);
  writeFileSync(join(d, "AGENTS.md"), read(d).replace("- Key files, read these first:", "- Start with"));
  assert.equal(planFix(d, [sf("`z.ts`, `y.ts`")]).changed, false);
});

test("damaged markers stop the fix instead of guessing", () => {
  for (const bad of [`a\n${BLOCK_START}\nno end`, `a\n${BLOCK_END}\n${BLOCK_START}\n`, `${BLOCK_START}\n${BLOCK_END}\n${BLOCK_START}\n${BLOCK_END}\n`, `${BLOCK_END}`]) {
    const d = repo({ "AGENTS.md": bad });
    const p = planFix(d, rules);
    assert.ok(p.problem, bad);
    assert.equal(p.changed, false);
    applyFix(p);
    assert.equal(read(d), bad);
  }
});

function gitApplies(before: string | null, after: string) {
  const d = repo(before === null ? {} : { "AGENTS.md": before });
  execFileSync("git", ["init", "-q"], { cwd: d });
  writeFileSync(join(d, "p.diff"), unifiedDiff(before ?? "", after, "AGENTS.md") + "\n");
  execFileSync("git", ["apply", "--whitespace=nowarn", "p.diff"], { cwd: d, stdio: "pipe" });
  assert.equal(read(d), after);
}

test("the printed diff applies with git apply (existing, new, and block update)", () => {
  const d = repo({ "AGENTS.md": "# Title\n\none\ntwo\nthree\nfour\nfive\n" });
  const p = planFix(d, rules.slice(0, 2));
  gitApplies(p.before, p.after);
  applyFix(p);
  const q = planFix(d, rules);
  gitApplies(q.before, q.after);
  const n = planFix(repo(), rules);
  gitApplies(null, n.after);
});

test("unifiedDiff: random edits round-trip through git apply", () => {
  const r = rng(7);
  for (let i = 0; i < 120; i++) {
    const a = Array.from({ length: 1 + r.int(40) }, () => `line ${r.int(12)}`);
    const b = a.flatMap((l) => (r.chance(0.15) ? [] : r.chance(0.15) ? [l, `new ${r.int(99)}`] : r.chance(0.1) ? [`changed ${r.int(99)}`] : [l]));
    if (!b.length) b.push("only");
    const before = a.join("\n") + (r.chance(0.3) ? "" : "\n");
    const after = b.join("\n") + (r.chance(0.3) ? "" : "\n");
    if (before !== after) gitApplies(before, after);
  }
});

test("a repeated instruction is skipped when the file already says much the same", () => {
  const say = (text: string) => F("say:" + text, text);
  const d = repo({ "AGENTS.md": "# Rules\n\n- We use pnpm here, never npm.\n" });
  const p = planFix(d, [say("Use pnpm, not npm."), say("Never push to the main branch.")]);
  assert.deepEqual(p.rules.map((r) => r.text), ["Never push to the main branch."]);
  applyFix(p);
  // the same lesson under a drifted key and wording is not added again
  assert.equal(planFix(d, [F("say:other key", "Please never push to main branch.")]).changed, false);
  // non-instruction rules are matched by key and exact text only
  assert.equal(planFix(d, [F("ask:shell:git push", "Ask before running `git push` on the main branch.")]).changed, true);
});
