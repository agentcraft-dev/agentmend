import { basename } from "node:path";
import type { Analysis } from "./analyze.js";
import type { AgentKind, Finding } from "./types.js";

export const AGENT_NAMES: Record<AgentKind, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" };
import { plural } from "./util.js";

const useColor = !process.env.NO_COLOR && (process.stdout.isTTY || !!process.env.FORCE_COLOR);
const c = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = c("1");
export const dim = c("2");
export const red = c("31");
export const green = c("32");
export const yellow = c("33");
export const cyan = c("36");

const gradeColor = (g: string) => (g <= "B" ? green : g === "C" ? yellow : red);
const sevMark = (f: Finding) => (f.severity === "high" ? red("●") : f.severity === "medium" ? yellow("●") : dim("●"));
const tick = (s: string) => s.replace(/`([^`]+)`/g, (_, x) => cyan(x));

export function renderSummary(a: Analysis, opts: { limit?: number; title?: string } = {}): string {
  const s = a.stats;
  const out: string[] = [];
  const agents = Object.entries(s.byAgent)
    .map(([k, v]) => `${AGENT_NAMES[k as AgentKind] ?? k} ${v}`)
    .join(", ");
  out.push("");
  out.push(`  ${bold(opts.title ?? "agentmend retro")}  ${dim(`${plural(s.sessions, "session")} (${agents || "none"}) · ${plural(s.projects, "project")}`)}`);
  out.push("");
  out.push(
    `  Grade ${bold(gradeColor(a.grade)(a.grade))} ${dim(`${a.score}/100`)}   ${s.toolCalls} tool calls · ${red(String(s.failedCalls))} failed · ${yellow(String(s.stopped))} stopped by you · ${bold(String(a.repeats.length))} repeated mistakes`,
  );
  out.push("");
  if (!a.findings.length) {
    out.push(`  ${green("No recurring problems found.")} Your agents are doing fine, or there isn't much history yet.`);
    return out.join("\n");
  }
  // Group by project
  const groups = new Map<string, Finding[]>();
  for (const f of a.findings) {
    const k = f.cwd ?? "(unknown project)";
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(f);
  }
  const limit = opts.limit ?? 6;
  const sorted = [...groups.entries()].sort((x, y) => y[1].reduce((n, f) => n + f.count, 0) - x[1].reduce((n, f) => n + f.count, 0));
  for (const [cwd, fs] of sorted.slice(0, 8)) {
    out.push(`  ${bold(basename(cwd))} ${dim(cwd)}`);
    for (const f of fs.slice(0, limit)) {
      out.push(`    ${sevMark(f)} ${tick(f.title)}`);
      if (f.rule) out.push(`      ${green("fix →")} ${tick(f.rule.text)}`);
    }
    if (fs.length > limit) out.push(dim(`    … ${fs.length - limit} more (use --limit)`));
    out.push("");
  }
  if (sorted.length > 8) out.push(dim(`  … and ${sorted.length - 8} more projects`), "");
  out.push(`  ${dim("Next:")} cd into a repo and run ${cyan("npx agentmend fix")} to preview the AGENTS.md diff, or ${cyan("npx agentmend card")} for a shareable report card.`);
  out.push(`  ${dim("Want judgment, not just counting? Tell your agent:")} ${cyan('run "npx agentmend brief" and follow it')}`);
  out.push("");
  return out.join("\n");
}

export function colorDiff(d: string): string {
  return d
    .split("\n")
    .map((l) => (l.startsWith("+++") || l.startsWith("---") ? bold(l) : l.startsWith("+") ? green(l) : l.startsWith("-") ? red(l) : l.startsWith("@@") ? cyan(l) : l))
    .join("\n");
}
