import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { jaccard, tokens } from "./detectors/human.js";
import type { Finding, Rule } from "./types.js";

export const BLOCK_START = "<!-- agentmend:start -->";
export const BLOCK_END = "<!-- agentmend:end -->";

export interface FixPlan {
  target: string;
  created: boolean;
  before: string;
  after: string;
  rules: (Rule & { finding: Finding })[];
  skipped: number;
  changed: boolean;
  /** Set when the file cannot be edited safely; nothing is changed then. */
  problem?: string;
}

export function pickTarget(dir: string, explicit?: string): string {
  if (explicit) return resolve(dir, explicit);
  const agents = join(dir, "AGENTS.md");
  const claude = join(dir, "CLAUDE.md");
  if (existsSync(agents)) return agents;
  if (existsSync(claude)) return claude;
  return agents;
}

/** A repeated instruction is skipped when some line of the file already says much the same (spec 7.3). */
function saidAlready(text: string, fileLines: Set<string>[]): boolean {
  const t = tokens(text);
  return fileLines.some((l) => jaccard(t, l) >= 0.5);
}

const KEY_RE = /<!-- am:(.+?) -->/g;
const START_FILES_PREFIX = "- Key files, read these first:";
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

export function planFix(dir: string, findings: Finding[], opts: { target?: string; max?: number } = {}): FixPlan {
  const target = pickTarget(dir, opts.target);
  const created = !existsSync(target);
  const before = created ? "" : readFileSync(target, "utf8");
  const plan: FixPlan = { target, created, before, after: before, rules: [], skipped: 0, changed: false };

  const starts = count(before, BLOCK_START);
  const ends = count(before, BLOCK_END);
  const startIdx = before.indexOf(BLOCK_START);
  const endIdx = before.indexOf(BLOCK_END);
  if (starts > 1 || ends > 1 || starts !== ends || (starts === 1 && endIdx < startIdx)) {
    plan.problem = `the agentmend markers in ${target} are damaged (found ${starts} start and ${ends} end). Fix or remove them, then run again.`;
    return plan;
  }
  const hasBlock = starts === 1;
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  // Everything a human left inside the block is kept byte for byte (spec 7.4).
  let body = hasBlock ? before.slice(startIdx + BLOCK_START.length, endIdx).replace(/\s+$/, "") : "";
  const kept = new Set<string>();
  for (const m of body.matchAll(KEY_RE)) kept.add(m[1]);
  const existingBullets = body.split(/\r?\n/).filter((l) => /^\s*[-*] /.test(l)).length;

  const max = opts.max ?? 15;
  const lower = before.toLowerCase();
  const fileLines = before.split(/\r?\n/).map((l) => tokens(l.replace(/<!--.*?-->/g, ""))).filter((t) => t.size >= 2);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const f of findings) {
    if (!f.rule || seen.has(f.rule.key)) continue;
    seen.add(f.rule.key);
    const line = `- ${f.rule.text} <!-- am:${f.rule.key} -->`;
    if (kept.has(f.rule.key)) {
      // The list of start files drifts; refresh it unless a human reworded the bullet.
      if (f.rule.key === "start-files") {
        const old = body.split(/\r?\n/).find((l) => l.startsWith(START_FILES_PREFIX) && l.endsWith("<!-- am:start-files -->"));
        if (old && old !== line) {
          body = body.replace(old, () => line);
          plan.rules.push({ ...f.rule, finding: f });
        }
      }
      continue;
    }
    // A rule has to earn its place in the context window.
    if (f.severity === "low" && f.sessions < 2) {
      plan.skipped++;
      continue;
    }
    // Already said somewhere in the file?
    if (lower.includes(f.rule.text.toLowerCase().replace(/\.$/, "")) || (f.rule.key.startsWith("say:") && saidAlready(f.rule.text, fileLines))) {
      plan.skipped++;
      continue;
    }
    if (existingBullets + lines.length >= max) {
      plan.skipped++;
      continue;
    }
    lines.push(line);
    plan.rules.push({ ...f.rule, finding: f });
  }
  if (!plan.rules.length) return plan;

  let block: string;
  if (hasBlock) {
    block = BLOCK_START + body + (lines.length ? eol + lines.join(eol) : "") + eol + BLOCK_END;
    plan.after = before.slice(0, startIdx) + block + before.slice(endIdx + BLOCK_END.length);
  } else {
    block = [
      BLOCK_START,
      "## Lessons from past agent sessions",
      "",
      "_Found by [agentmend](https://github.com/agentcraft-dev/agentmend) in local agent session logs. Edit or delete freely; re-runs keep your edits._",
      "",
      ...lines,
      BLOCK_END,
    ].join(eol);
    if (created) plan.after = `# AGENTS.md${eol}${eol}${block}${eol}`;
    else plan.after = before + (before.endsWith(eol) ? "" : eol) + (before.trim() ? eol : "") + block + eol;
  }
  plan.changed = plan.after !== before;
  return plan;
}

export function applyFix(plan: FixPlan) {
  if (plan.changed) writeFileSync(plan.target, plan.after);
}

const NO_EOL = "\u0000";

function diffLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  else lines[lines.length - 1] += NO_EOL; // a last line without a newline differs from one with it
  return lines;
}

/** Unified diff (LCS on lines) that `git apply` and `patch` accept. Instruction files are small. */
export function unifiedDiff(a: string, b: string, name: string, context = 3): string {
  const A = diffLines(a);
  const B = diffLines(b);
  const n = A.length;
  const m = B.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  type Op = { t: " " | "-" | "+"; s: string; ai: number; bi: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) ops.push({ t: " ", s: A[i], ai: i++, bi: j++ });
    else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) ops.push({ t: "-", s: A[i], ai: i++, bi: j });
    else ops.push({ t: "+", s: B[j], ai: i, bi: j++ });
  }
  const out = [`--- ${a ? "a/" + name : "/dev/null"}`, `+++ ${b ? "b/" + name : "/dev/null"}`];
  // Hunks: every change with `context` lines around it; overlapping ranges merge.
  const ranges: [number, number][] = [];
  ops.forEach((o, k) => {
    if (o.t === " ") return;
    const lo = Math.max(0, k - context);
    const hi = Math.min(ops.length, k + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else ranges.push([lo, hi]);
  });
  for (const [lo, hi] of ranges) {
    const h = ops.slice(lo, hi);
    const aLen = h.filter((o) => o.t !== "+").length;
    const bLen = h.filter((o) => o.t !== "-").length;
    // With a zero-length side the start is the line before the hunk.
    out.push(`@@ -${aLen ? h[0].ai + 1 : h[0].ai},${aLen} +${bLen ? h[0].bi + 1 : h[0].bi},${bLen} @@`);
    for (const o of h) {
      if (o.s.endsWith(NO_EOL)) out.push(o.t + o.s.slice(0, -1), "\\ No newline at end of file");
      else out.push(o.t + o.s);
    }
  }
  return out.join("\n");
}
