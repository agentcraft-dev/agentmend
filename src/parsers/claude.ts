import { basename } from "node:path";
import type { Session, SessionEvent } from "../types.js";
import { MAX_ASSISTANT_TEXT, MAX_USER_TEXT, clip, obj, str, streamJsonl } from "../util.js";
import { newContext, noteUnknown, type ParseContext } from "./common.js";

/**
 * Claude Code writes one JSONL file per session under
 * ~/.claude/projects/<slugified-cwd>/<session-id>.jsonl (spec 3.3).
 */
const SKIP_USER_PREFIXES = [
  "<command-name>",
  "<command-message>",
  "<command-args>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "<local-command-caveat>",
  "<system-reminder>",
  "<bash-input>",
  "<bash-stdout>",
  "<bash-stderr>",
  "<user-memory-input>",
  "<task-notification>",
  "Caveat: The messages below",
  "This session is being continued from a previous conversation",
];

const REJECT_RE = /doesn't want to proceed with this tool use|tool use was rejected|Permission to use .{0,80} (?:was|has been) denied/i;

/** Record types that are known and carry nothing we use. */
const IGNORED_TYPES = new Set(["summary", "system", "file-history-snapshot", "queue-operation", "progress", "attachment", "custom-title", "ai-title", "last-prompt", "tag"]);

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content) {
    if (typeof c === "string") parts.push(c);
    else if (obj(c)?.type === "text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.join("\n");
}

function normTool(name: string): string {
  switch (name) {
    case "Bash":
      return "shell";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "edit";
    case "Write":
      return "write";
    case "Read":
      return "read";
    default:
      return name;
  }
}

export async function parseClaudeFile(file: string, ctx: ParseContext = newContext()): Promise<Session | null> {
  const s: Session = { agent: "claude", id: basename(file, ".jsonl"), file, events: [] };
  const seenTool = new Set<string>();

  for await (const o of streamJsonl(file, ctx.stats)) {
    const uuid = str(o.uuid);
    if (uuid) {
      if (ctx.seen.has(uuid)) {
        ctx.stats.duplicate++;
        continue;
      }
      ctx.seen.add(uuid);
    }
    const sid = str(o.sessionId);
    if (sid) s.id = sid;
    if (!s.cwd) s.cwd = str(o.cwd);
    const ts = str(o.timestamp);
    if (!s.startedAt && ts) s.startedAt = ts;

    if (o.type !== "user" && o.type !== "assistant") {
      if (!IGNORED_TYPES.has(o.type)) noteUnknown(ctx.stats, o.type);
      continue;
    }
    const msg = obj(o.message);
    if (!msg) continue;

    if (o.type === "user") {
      if (o.isMeta || o.isCompactSummary) continue;
      const content = msg.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          if (obj(c)?.type !== "tool_result" || typeof c.tool_use_id !== "string") continue;
          const out = textOf(c.content);
          const rejected = REJECT_RE.test(out.slice(0, 600));
          const m = /^Exit code (\d{1,3})\b/m.exec(out.slice(0, 2000));
          s.events.push({
            kind: "tool_result",
            id: c.tool_use_id,
            isError: c.is_error === true || rejected || out.includes("<tool_use_error>"),
            exitCode: m ? Number(m[1]) : undefined,
            output: clip(out),
            outputLen: out.length,
            rejected,
            ts,
          });
        }
      }
      const text = textOf(content).trim();
      if (!text) continue;
      if (text.startsWith("[Request interrupted by user")) {
        s.events.push({ kind: "interrupt", ts });
        continue;
      }
      if (o.isSidechain) continue; // a prompt the main agent wrote for a subagent
      if (SKIP_USER_PREFIXES.some((p) => text.startsWith(p))) continue;
      s.events.push({ kind: "user", text: text.slice(0, MAX_USER_TEXT), ts });
    } else {
      if (!Array.isArray(msg.content)) continue;
      for (const c of msg.content) {
        const b = obj(c);
        if (!b) continue;
        if (b.type === "text" && typeof b.text === "string" && b.text) {
          s.events.push({ kind: "assistant", text: b.text.slice(0, MAX_ASSISTANT_TEXT), ts });
        } else if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
          if (seenTool.has(b.id)) continue;
          seenTool.add(b.id);
          const input = obj(b.input) ?? {};
          const ev: SessionEvent = { kind: "tool_call", id: b.id, rawTool: b.name, tool: normTool(b.name), ts };
          const cmd = str(input.command);
          if (cmd) ev.command = cmd.slice(0, 4000);
          const p = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
          if (p) ev.path = p.slice(0, 1000);
          s.events.push(ev);
        }
      }
    }
  }
  return s.events.length ? s : null;
}
