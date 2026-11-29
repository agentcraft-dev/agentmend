#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { analyze, forProject } from "./analyze.js";
import { renderBrief } from "./brief.js";
import { renderHtml, renderSvg } from "./card.js";
import { ALL_AGENTS, loadSessions, type Scanned } from "./discover.js";
import { applyFix, planFix, unifiedDiff } from "./fix.js";
import { AGENT_NAMES, bold, colorDiff, cyan, dim, green, renderSummary, yellow } from "./render.js";
import type { AgentKind } from "./types.js";
import { parseSince, plural } from "./util.js";
import { VERSION } from "./version.js";

const HELP = `agentmend ${VERSION}: a retro for your coding agents

Reads local Claude Code, Codex and Gemini CLI session logs, finds the mistakes your agents
keep repeating, and writes the fixes into AGENTS.md / CLAUDE.md.
Everything runs on your machine. Nothing is uploaded.

Usage
  npx agentmend [scan]        Recurring problems across all your projects
  npx agentmend fix           Preview the AGENTS.md rules for the repo you're in
  npx agentmend fix --write   ...and write them
  npx agentmend brief         A brief for your own coding agent: it verifies and rewrites the rules
  npx agentmend card          Shareable HTML + SVG report card (redacted by default)
  npx agentmend doctor        What was found and parsed (no log content; safe to paste in a bug report)

Options
  --since <30d|2w|48h|date|all>  How far back to look (default: 30d)
  --agent <claude|codex|gemini>  Only read one agent's logs
  --project <dir>                Limit to sessions run in this directory
  --target <file>                fix: file to write (default: AGENTS.md, or CLAUDE.md if only that exists)
  --max <n>                      fix: max rules in the block (default: 15)
  --check                        fix: exit 1 if there are new rules (for CI or hooks)
  --out <file>                   card: output path (default: agentmend-card.html); brief: write to a file instead of stdout
  --reveal                       card: include commands, paths and project names
  --limit <n>                    scan: findings shown per project (default: 6)
  --json                         Machine-readable output
  --claude-dir, --codex-dir, --gemini-dir   Override log locations
  -v, --version · -h, --help
`;

class UsageError extends Error {}

function int(v: string | undefined, name: string, min: number): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new UsageError(`--${name} must be a whole number of at least ${min}`);
  return n;
}

async function main() {
  let parsed;
  try {
    parsed = parseCli();
  } catch (e: any) {
    throw new UsageError(e?.message ?? String(e));
  }
  const { values, positionals } = parsed;
  await run(values, positionals);
}

function parseCli() {
  return parseArgs({
    allowPositionals: true,
    options: {
      since: { type: "string", default: "30d" },
      agent: { type: "string" },
      project: { type: "string" },
      target: { type: "string" },
      max: { type: "string" },
      out: { type: "string" },
      reveal: { type: "boolean", default: false },
      write: { type: "boolean", short: "w", default: false },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
      "claude-dir": { type: "string" },
      "codex-dir": { type: "string" },
      "gemini-dir": { type: "string" },
      check: { type: "boolean", default: false },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
}

async function run(values: ReturnType<typeof parseCli>["values"], positionals: string[]) {
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void console.log(VERSION);

  const cmd = positionals[0] ?? "scan";
  if (!["scan", "fix", "brief", "card", "doctor"].includes(cmd) || positionals.length > 1) {
    throw new UsageError(`Unknown command "${positionals.join(" ")}". Commands: scan, fix, brief, card, doctor.`);
  }
  const limit = int(values.limit, "limit", 1);
  const max = int(values.max, "max", 1);
  let agents: AgentKind[] | undefined;
  if (values.agent) {
    if (!ALL_AGENTS.includes(values.agent as AgentKind)) throw new UsageError(`--agent must be one of: ${ALL_AGENTS.join(", ")}`);
    agents = [values.agent as AgentKind];
  }
  let sinceMs: number;
  try {
    sinceMs = parseSince(values.since);
  } catch (e: any) {
    throw new UsageError(e.message);
  }
  const project = cmd === "fix" || cmd === "brief" ? resolve(values.project ?? ".") : values.project ? resolve(values.project) : undefined;

  const { sessions, scanned } = await loadSessions({
    sinceMs,
    agents,
    project,
    claudeDir: values["claude-dir"],
    codexDir: values["codex-dir"],
    geminiDir: values["gemini-dir"],
  });

  if (cmd === "doctor") return doctor(scanned, sessions.length, values.json!, values.since!);

  if (!sessions.length) {
    const where = scanned.map((s) => `  ${s.agent}: ${s.dir} ${s.found ? dim(`(${plural(s.files, "file")})`) : dim("(not found)")}`).join("\n");
    const scope = project ? ` for ${project}` : "";
    console.error(`No agent sessions found${scope} (since: ${values.since}).\nLooked in:\n${where}`);
    if (cmd === "fix" || cmd === "brief") console.error(`\nRun this from the root of a repo you've used Claude Code or Codex in, or pass --project <dir>.`);
    process.exit(1);
  }

  const a = analyze(sessions);
  const sinceLabel = values.since === "all" ? "all time" : `last ${values.since}`;

  if (cmd === "scan") {
    if (values.json) return void console.log(JSON.stringify({ version: VERSION, ...a, repeats: undefined }, null, 2));
    console.log(renderSummary(a, { limit }));
    return;
  }

  if (cmd === "card") {
    const out = resolve(values.out ?? "agentmend-card.html");
    const svgOut = out.replace(/\.html?$/i, "") + ".svg";
    writeFileSync(out, renderHtml(a, { reveal: values.reveal, sinceLabel }));
    writeFileSync(svgOut, renderSvg(a, { reveal: values.reveal, sinceLabel }));
    if (values.json) return void console.log(JSON.stringify({ html: out, svg: svgOut, grade: a.grade, score: a.score }));
    console.log(`\n  ${bold("Report card")} ${a.grade} (${a.score}/100)`);
    console.log(`  ${green("✓")} ${relative(process.cwd(), out) || out}`);
    console.log(`  ${green("✓")} ${relative(process.cwd(), svgOut) || svgOut} ${dim("(1200×630, for posts and READMEs)")}`);
    console.log(
      values.reveal
        ? `  ${yellow("!")} --reveal: includes commands, paths and project names. Check before sharing.\n`
        : `  ${dim("Redacted: counts and generic labels only. No prompts, code, commands, file or project names.")}\n`,
    );
    return;
  }

  // fix
  const findings = forProject(a.findings, project!);
  const plan = planFix(project!, findings, { target: values.target, max });
  const name = relative(project!, plan.target) || basename(plan.target);
  if (plan.problem) throw new Error(plan.problem);
  if (cmd === "brief") {
    const text = renderBrief(a, findings, plan, project!);
    if (values.out) {
      writeFileSync(resolve(values.out), text);
      console.error(`Wrote ${values.out}. Hand it to your agent, for example: "Read ${values.out} and follow it."`);
    } else process.stdout.write(text);
    return;
  }
  if (values.json) {
    return void console.log(
      JSON.stringify({ target: plan.target, changed: plan.changed, rules: plan.rules.map(({ finding, ...r }) => ({ ...r, evidence: finding.title })), diff: unifiedDiff(plan.before, plan.after, name) }, null, 2),
    );
  }
  console.log(`\n  ${bold("agentmend fix")} ${dim(`${project} · ${plural(sessions.length, "session")} · ${sinceLabel}`)}\n`);
  if (values.check && !values.write) {
    if (plan.changed) {
      console.log(`  ${yellow("!")} ${plural(plan.rules.length, "new rule")} for ${name}. Run ${cyan("npx agentmend fix")} to see them.\n`);
      process.exitCode = 1;
    } else console.log(`  ${green("✓")} ${name} is up to date.\n`);
    return;
  }
  if (!plan.changed) {
    console.log(`  ${green("Nothing new to add.")} ${findings.length ? `${plural(findings.length, "finding")}, but none needs a new rule${plan.skipped ? ` (${plan.skipped} low-signal skipped)` : ""}.` : "No recurring problems in this repo."}\n`);
    return;
  }
  for (const r of plan.rules) {
    console.log(`  ${green("+")} ${r.text.replace(/`([^`]+)`/g, (_, x) => cyan(x))}`);
    console.log(`    ${dim("because: " + r.finding.title.replace(/`/g, ""))}`);
  }
  console.log("\n" + colorDiff(unifiedDiff(plan.before, plan.after, name)) + "\n");
  if (values.write) {
    applyFix(plan);
    console.log(`  ${green("✓")} ${plan.created ? "Created" : "Updated"} ${name}. Review it with ${cyan(`git diff ${name}`)}.`);
    if (basename(plan.target) === "AGENTS.md" && sessions.some((s) => s.agent === "claude")) {
      console.log(dim(`  Tip: Claude Code reads CLAUDE.md. If you don't have one, create it with the single line "@AGENTS.md".`));
    }
    console.log("");
  } else {
    console.log(`  ${dim("Dry run.")} Apply with ${cyan("npx agentmend fix --write")}${plan.skipped ? dim(` · ${plan.skipped} low-signal finding(s) left out`) : ""}\n`);
  }
}

function doctor(scanned: Scanned[], kept: number, json: boolean, since: string) {
  const rows = scanned.map((s) => ({
    agent: s.agent,
    dir: s.dir,
    found: s.found,
    files: s.files,
    sessions: s.sessions,
    unreadableFiles: s.failedFiles,
    records: s.stats.lines,
    invalidRecords: s.stats.invalid,
    duplicateRecords: s.stats.duplicate,
    unknownRecordTypes: Object.fromEntries([...s.stats.unknown.entries()].sort((a, b) => b[1] - a[1])),
  }));
  if (json) return void console.log(JSON.stringify({ version: VERSION, node: process.version, platform: process.platform, since, sessionsInScope: kept, agents: rows }, null, 2));
  console.log(`\n  ${bold("agentmend doctor")} ${dim(`v${VERSION} · node ${process.version} · ${process.platform} · since ${since}`)}\n`);
  for (const r of rows) {
    const label = AGENT_NAMES[r.agent] + (r.agent === "gemini" ? dim(" (experimental)") : "");
    console.log(`  ${r.found ? green("✓") : dim("–")} ${bold(label)} ${dim(r.dir)}`);
    if (!r.found) {
      console.log(dim("      not found\n"));
      continue;
    }
    console.log(`      ${plural(r.files, "file")} → ${plural(r.sessions, "session")} · ${r.records} records · ${r.invalidRecords} invalid · ${r.duplicateRecords} duplicate${r.unreadableFiles ? ` · ${yellow(String(r.unreadableFiles))} unreadable files` : ""}`);
    const unknown = Object.entries(r.unknownRecordTypes);
    if (unknown.length) console.log(`      ${yellow("unknown record types:")} ${unknown.map(([k, v]) => `${k} ×${v}`).join(", ")}`);
    console.log("");
  }
  console.log(dim(`  ${plural(kept, "session")} in scope. This output holds no log content; paste it into an issue if something looks off.\n`));
}

main().catch((e) => {
  console.error(`agentmend: ${e?.message ?? e}`);
  if (e instanceof UsageError) console.error(`Run "agentmend --help" for usage.`);
  process.exit(e instanceof UsageError ? 2 : 1);
});
