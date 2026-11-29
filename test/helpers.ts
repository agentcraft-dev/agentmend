import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadSessions } from "../src/discover.js";
import { analyze } from "../src/analyze.js";

/** Small deterministic PRNG (mulberry32) so fuzz failures can be replayed from the seed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
    chance: (p: number) => next() < p,
  };
}

export type Step =
  | { user: string }
  | { say: string }
  | { interrupt: true }
  | { sh: string; out?: string; exit?: number; reject?: boolean; noResult?: boolean }
  | { edit: string; fail?: string; reject?: boolean }
  | { read: string; fail?: boolean };

export interface SessionSpec {
  agent: "claude" | "codex" | "gemini";
  id: string;
  cwd: string;
  steps: Step[];
  /** ISO start time; defaults to a fixed recent date. */
  at?: string;
}

const REJECT_TEXT = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

export function claudeLines(s: SessionSpec): any[] {
  let t = Date.parse(s.at ?? "2026-11-20T09:00:00Z");
  let n = 0;
  const ts = () => new Date((t += 1000)).toISOString();
  const base = { sessionId: s.id, cwd: s.cwd, version: "2.1.0", gitBranch: "main", userType: "external", isSidechain: false };
  const lines: any[] = [];
  const u = (content: any) => lines.push({ ...base, type: "user", uuid: `${s.id}-u${n++}`, timestamp: ts(), message: { role: "user", content } });
  const a = (content: any[]) => lines.push({ ...base, type: "assistant", uuid: `${s.id}-a${n++}`, timestamp: ts(), message: { role: "assistant", content } });
  const tool = (name: string, input: any, result: string | undefined, error: boolean) => {
    const id = `toolu_${s.id}_${n++}`;
    a([{ type: "tool_use", id, name, input }]);
    if (result !== undefined) u([{ type: "tool_result", tool_use_id: id, content: result, is_error: error }]);
  };
  for (const st of s.steps) {
    if ("user" in st) u(st.user);
    else if ("say" in st) a([{ type: "text", text: st.say }]);
    else if ("interrupt" in st) u([{ type: "text", text: "[Request interrupted by user for tool use]" }]);
    else if ("sh" in st) {
      const exit = st.exit ?? 0;
      const out = st.reject ? REJECT_TEXT : (exit ? `Exit code ${exit}\n` : "") + (st.out ?? "");
      tool("Bash", { command: st.sh }, st.noResult ? undefined : out, !!st.reject || exit !== 0);
    } else if ("edit" in st) {
      const p = st.edit.startsWith("/") ? st.edit : `${s.cwd}/${st.edit}`;
      tool("Edit", { file_path: p, old_string: "a", new_string: "b" }, st.reject ? REJECT_TEXT : st.fail ? `<tool_use_error>${st.fail}</tool_use_error>` : "The file has been updated.", !!st.fail || !!st.reject);
    } else if ("read" in st) {
      const p = st.read.startsWith("/") ? st.read : `${s.cwd}/${st.read}`;
      tool("Read", { file_path: p }, st.fail ? "<tool_use_error>File does not exist.</tool_use_error>" : "1→x", !!st.fail);
    }
  }
  return lines;
}

export function codexLines(s: SessionSpec): any[] {
  let t = Date.parse(s.at ?? "2026-11-20T09:00:00Z");
  let n = 0;
  const ts = () => new Date((t += 1000)).toISOString();
  const lines: any[] = [{ timestamp: ts(), type: "session_meta", payload: { id: s.id, timestamp: new Date(t).toISOString(), cwd: s.cwd, originator: "codex_cli_rs" } }];
  const item = (payload: any) => lines.push({ timestamp: ts(), type: "response_item", payload });
  item({ type: "message", role: "user", content: [{ type: "input_text", text: `<environment_context>\n  <cwd>${s.cwd}</cwd>\n</environment_context>` }] });
  for (const st of s.steps) {
    if ("user" in st) {
      item({ type: "message", role: "user", content: [{ type: "input_text", text: st.user }] });
      lines.push({ timestamp: ts(), type: "event_msg", payload: { type: "user_message", message: st.user } });
    } else if ("say" in st) item({ type: "message", role: "assistant", content: [{ type: "output_text", text: st.say }] });
    else if ("interrupt" in st) lines.push({ timestamp: ts(), type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } });
    else if ("sh" in st) {
      const call_id = `call_${s.id}_${n++}`;
      item({ type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", st.sh] }), call_id });
      if (!st.noResult)
        item({ type: "function_call_output", call_id, output: st.reject ? "exec command rejected by user" : JSON.stringify({ output: st.out ?? "", metadata: { exit_code: st.exit ?? 0 } }) });
    } else if ("edit" in st) {
      const call_id = `call_${s.id}_${n++}`;
      item({ type: "custom_tool_call", name: "apply_patch", input: `*** Begin Patch\n*** Update File: ${st.edit}\n@@\n-a\n+b\n*** End Patch`, call_id });
      item({ type: "custom_tool_call_output", call_id, output: st.reject ? "patch rejected by user" : st.fail ? `apply_patch verification failed: ${st.fail}` : "Success. Updated the following files:\nM x" });
    } else if ("read" in st) {
      const call_id = `call_${s.id}_${n++}`;
      item({ type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", `cat ${st.read}`] }), call_id });
      item({ type: "function_call_output", call_id, output: JSON.stringify({ output: st.fail ? `cat: ${st.read}: No such file or directory` : "x", metadata: { exit_code: st.fail ? 1 : 0 } }) });
    }
  }
  return lines;
}

export function geminiDoc(s: SessionSpec): any {
  let t = Date.parse(s.at ?? "2026-11-20T09:00:00Z");
  let n = 0;
  const ts = () => new Date((t += 1000)).toISOString();
  const messages: any[] = [];
  const call = (name: string, args: any, status: string, result: string) =>
    messages.push({ id: `m${n}`, timestamp: ts(), type: "gemini", content: "", toolCalls: [{ id: `g_${s.id}_${n++}`, name, args, status, resultDisplay: result }] });
  for (const st of s.steps) {
    if ("user" in st) messages.push({ id: `m${n++}`, timestamp: ts(), type: "user", content: st.user });
    else if ("say" in st) messages.push({ id: `m${n++}`, timestamp: ts(), type: "gemini", content: st.say });
    else if ("sh" in st) call("run_shell_command", { command: st.sh }, st.reject ? "cancelled" : st.exit ? "error" : "success", (st.out ?? "") + (st.exit ? `\nExit Code: ${st.exit}` : ""));
    else if ("edit" in st) call("replace", { file_path: `${s.cwd}/${st.edit}` }, st.reject ? "cancelled" : st.fail ? "error" : "success", st.fail ?? "ok");
    else if ("read" in st) call("read_file", { absolute_path: `${s.cwd}/${st.read}` }, st.fail ? "error" : "success", st.fail ? "File not found" : "x");
  }
  return { sessionId: s.id, projectHash: createHash("sha256").update(s.cwd).digest("hex"), startTime: s.at ?? "2026-11-20T09:00:00Z", messages };
}

export interface Home {
  root: string;
  dirs: { claudeDir: string; codexDir: string; geminiDir: string };
  cliArgs: string[];
}

export function makeHome(): Home {
  const root = mkdtempSync(join(tmpdir(), "agentmend-t-"));
  const dirs = { claudeDir: join(root, ".claude", "projects"), codexDir: join(root, ".codex", "sessions"), geminiDir: join(root, ".gemini", "tmp") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  return { root, dirs, cliArgs: ["--claude-dir", dirs.claudeDir, "--codex-dir", dirs.codexDir, "--gemini-dir", dirs.geminiDir, "--since", "all"] };
}

export function writeSession(home: Home, s: SessionSpec): string {
  if (s.agent === "claude") {
    const dir = join(home.dirs.claudeDir, s.cwd.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `${s.id}.jsonl`);
    writeFileSync(f, claudeLines(s).map((l) => JSON.stringify(l)).join("\n") + "\n");
    return f;
  }
  if (s.agent === "codex") {
    const dir = join(home.dirs.codexDir, "2026", "11", "20");
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `rollout-2026-11-20T09-00-00-${s.id}.jsonl`);
    writeFileSync(f, codexLines(s).map((l) => JSON.stringify(l)).join("\n") + "\n");
    return f;
  }
  const doc = geminiDoc(s);
  const dir = join(home.dirs.geminiDir, doc.projectHash, "chats");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `session-${s.id}.json`);
  writeFileSync(f, JSON.stringify(doc));
  return f;
}

/** Write the sessions to a fresh fake home and analyze them. */
export async function run(specs: SessionSpec[], project?: string) {
  const home = makeHome();
  for (const s of specs) writeSession(home, s);
  const { sessions, scanned } = await loadSessions({ ...home.dirs, project });
  return { home, sessions, scanned, analysis: analyze(sessions) };
}

export const CWD = "/work/acme";
/** n sessions with the same steps. */
export const times = (n: number, agent: SessionSpec["agent"], steps: Step[], prefix = "s"): SessionSpec[] =>
  Array.from({ length: n }, (_, i) => ({ agent, id: `${prefix}${i}`, cwd: CWD, steps }));
