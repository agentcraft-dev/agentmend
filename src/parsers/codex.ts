import { basename } from "node:path";
import type { Session, SessionEvent } from "../types.js";
import { MAX_ASSISTANT_TEXT, MAX_USER_TEXT, clip, obj, str, streamJsonl } from "../util.js";
import { newContext, noteUnknown, type ParseContext } from "./common.js";

/**
 * Codex CLI writes rollouts to ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.
 * Current files wrap every record as {timestamp, type, payload}; legacy files
 * hold bare response items. Both are handled (spec 3.4).
 */
const INJECTED_PREFIXES = ["<environment_context>", "<user_instructions>", "# AGENTS.md instructions", "<user_shell_command>", "<turn_aborted>"];

const REJECT_RE = /rejected by user|declined by user|user (?:denied|declined|rejected)/i;
const PATCH_FAIL_RE = /apply_patch verification failed|Failed to find expected lines|failed to apply patch/i;
const IGNORED_ITEMS = new Set(["reasoning", "web_search_call", "ghost_snapshot", "compaction", "state", "tool_search_call", "tool_search_output"]);
const IGNORED_TOP = new Set(["compacted", "state"]);

function parseArgs(a: unknown): Record<string, any> {
  if (typeof a === "string") {
    try {
      return obj(JSON.parse(a)) ?? { raw: a };
    } catch {
      return { raw: a };
    }
  }
  return obj(a) ?? {};
}

function commandOf(args: Record<string, any>): string | undefined {
  const c = args.command ?? args.cmd;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.length && c.every((x) => typeof x === "string")) {
    if (c.length >= 3 && /(^|\/)(ba|z)?sh$/.test(c[0]) && /^-l?c$/.test(c[1])) return c[2];
    return c.join(" ");
  }
  return undefined;
}

function patchPaths(patch: string): string[] {
  const out: string[] = [];
  const re = /^\*\*\* (?:Update|Add|Delete) File: (.{1,1000})$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(patch)) && out.length < 200) out.push(m[1].trim());
  return out;
}

function parseOutput(raw: unknown): { text: string; exitCode?: number } {
  let text = "";
  let exitCode: number | undefined;
  let j: Record<string, any> | undefined;
  if (typeof raw === "string") {
    text = raw;
    if (raw.startsWith("{")) {
      try {
        j = obj(JSON.parse(raw));
      } catch {
        /* plain text */
      }
    }
  } else if (obj(raw)) {
    j = obj(raw);
    text = "";
  }
  if (j) {
    if (typeof j.output === "string") text = j.output;
    else if (typeof j.content === "string") text = j.content;
    else if (!text) text = JSON.stringify(j);
    const ec = obj(j.metadata)?.exit_code ?? j.exit_code;
    if (typeof ec === "number" && Number.isFinite(ec)) exitCode = ec;
    else if (j.success === false) exitCode = 1;
  }
  if (exitCode === undefined) {
    const m = /(?:^|\n)(?:Exit code:|Process exited with code) (\d{1,3})\b/.exec(text.slice(0, 2000));
    if (m) exitCode = Number(m[1]);
  }
  return { text, exitCode };
}

export async function parseCodexFile(file: string, ctx: ParseContext = newContext()): Promise<Session | null> {
  const s: Session = { agent: "codex", id: basename(file, ".jsonl").replace(/^rollout-/, ""), file, events: [] };
  const callPaths = new Map<string, string[]>();
  let first = true;

  const pushUser = (raw: string, ts?: string) => {
    const text = raw.trim();
    if (!text || INJECTED_PREFIXES.some((x) => text.startsWith(x))) return;
    const clipped = text.slice(0, MAX_USER_TEXT);
    // The same message arrives as a response item and as an event; keep it once.
    for (let i = s.events.length - 1; i >= Math.max(0, s.events.length - 3); i--) {
      const e = s.events[i];
      if (e.kind === "user" && e.text === clipped) return;
    }
    s.events.push({ kind: "user", text: clipped, ts });
  };

  for await (const o of streamJsonl(file, ctx.stats)) {
    const wasFirst = first;
    first = false;
    const ts = str(o.timestamp);
    if (!s.startedAt && ts) s.startedAt = ts;
    const payload = obj(o.payload);

    if (o.type === "session_meta") {
      if (payload) {
        s.id = str(payload.id) ?? s.id;
        s.cwd = str(payload.cwd) ?? s.cwd;
        s.startedAt = str(payload.timestamp) ?? s.startedAt;
      }
      continue;
    }
    if (o.type === "turn_context") {
      if (!s.cwd) s.cwd = str(payload?.cwd);
      continue;
    }
    if (o.type === "event_msg") {
      if (payload?.type === "user_message" && typeof payload.message === "string") pushUser(payload.message, ts);
      else if (payload?.type === "turn_aborted" && (payload.reason ?? "interrupted") === "interrupted") s.events.push({ kind: "interrupt", ts });
      continue;
    }
    if (IGNORED_TOP.has(o.type) || o.record_type === "state") continue;

    // Legacy header line: {id, timestamp, instructions}
    if (o.type === undefined && wasFirst && typeof o.id === "string") {
      s.id = o.id;
      continue;
    }

    const item = o.type === "response_item" ? payload : o;
    if (!item) continue;

    switch (item.type) {
      case "message": {
        if (!Array.isArray(item.content)) break;
        const text = item.content
          .map((c: unknown) => str(obj(c)?.text) ?? "")
          .join("\n")
          .trim();
        if (!text) break;
        if (item.role === "user") {
          if (!s.cwd) {
            const m = /<cwd>([^<]{1,1000})<\/cwd>/.exec(text.slice(0, 5000));
            if (m) s.cwd = m[1].trim();
          }
          pushUser(text, ts);
        } else if (item.role === "assistant") {
          s.events.push({ kind: "assistant", text: text.slice(0, MAX_ASSISTANT_TEXT), ts });
        }
        break;
      }
      case "function_call":
      case "local_shell_call":
      case "custom_tool_call": {
        const id = str(item.call_id) ?? str(item.id) ?? `call-${s.events.length}`;
        const name = str(item.name) ?? (item.type === "local_shell_call" ? "shell" : "tool");
        const args = item.type === "custom_tool_call" ? { raw: item.input } : parseArgs(item.arguments ?? item.action);
        let command = commandOf(args);
        let paths: string[] = [];
        if (name === "apply_patch") {
          paths = patchPaths(str(args.raw) ?? str(args.input) ?? str(args.patch) ?? "");
        } else if (Array.isArray(args.command) && args.command[0] === "apply_patch") {
          paths = patchPaths(str(args.command[1]) ?? "");
        } else if (command && /^apply_patch\b/.test(command)) {
          paths = patchPaths(command);
        }
        const isPatch = paths.length > 0 || name === "apply_patch";
        callPaths.set(id, paths);
        const ev: SessionEvent = {
          kind: "tool_call",
          id,
          rawTool: name.slice(0, 100),
          tool: isPatch ? "edit" : command ? "shell" : name.slice(0, 100),
          command: isPatch ? undefined : command?.slice(0, 4000),
          path: paths[0],
          ts,
        };
        s.events.push(ev);
        // Multi-file patches: one edit per extra file so per-file counts stay honest.
        for (const extra of paths.slice(1)) s.events.push({ ...ev, id: `${id}#${extra}`, path: extra });
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        const id = str(item.call_id) ?? "";
        const { text, exitCode } = parseOutput(item.output);
        const rejected = REJECT_RE.test(text.slice(0, 300));
        const isError = rejected || PATCH_FAIL_RE.test(text.slice(0, 4000)) || (exitCode !== undefined && exitCode !== 0);
        const ids = [id, ...(callPaths.get(id) ?? []).slice(1).map((p) => `${id}#${p}`)];
        const output = clip(text);
        for (const rid of ids) s.events.push({ kind: "tool_result", id: rid, isError, exitCode, output, outputLen: text.length, rejected, ts });
        break;
      }
      default:
        if (!IGNORED_ITEMS.has(item.type)) noteUnknown(ctx.stats, o.type === "response_item" ? `response_item/${item.type}` : (o.type ?? item.type));
    }
  }
  return s.events.length ? s : null;
}
