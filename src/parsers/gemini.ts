import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Session, SessionEvent } from "../types.js";
import { MAX_ASSISTANT_TEXT, MAX_USER_TEXT, clip, obj, str } from "../util.js";
import { newContext, noteUnknown, type ParseContext } from "./common.js";

/**
 * Gemini CLI keeps one JSON document per session under
 * ~/.gemini/tmp/<project-hash>/chats/session-*.json (spec 3.5). Experimental.
 */
const MAX_FILE = 50 * 1024 * 1024;

function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((p) => (typeof p === "string" ? p : (str(obj(p)?.text) ?? ""))).join("\n");
  return str(obj(v)?.text) ?? "";
}

function resultText(tc: Record<string, any>): string {
  if (typeof tc.resultDisplay === "string") return tc.resultDisplay;
  const r = tc.result;
  if (typeof r === "string") return r;
  if (r === undefined || r === null) return "";
  try {
    return JSON.stringify(r) ?? "";
  } catch {
    return "";
  }
}

function normTool(name: string): string {
  switch (name) {
    case "run_shell_command":
      return "shell";
    case "replace":
    case "edit":
      return "edit";
    case "write_file":
      return "write";
    case "read_file":
      return "read";
    default:
      return name;
  }
}

export async function parseGeminiFile(file: string, ctx: ParseContext = newContext()): Promise<Session | null> {
  if ((await stat(file)).size > MAX_FILE) return null;
  let doc: Record<string, any> | undefined;
  try {
    doc = obj(JSON.parse(await readFile(file, "utf8")));
  } catch {
    /* not JSON */
  }
  if (!doc || !Array.isArray(doc.messages)) {
    ctx.stats.lines++;
    ctx.stats.invalid++;
    return null;
  }
  const s: Session = {
    agent: "gemini",
    id: str(doc.sessionId) ?? basename(file, ".json"),
    file,
    startedAt: str(doc.startTime),
    projectHash: str(doc.projectHash),
    events: [],
  };
  let n = 0;
  for (const raw of doc.messages) {
    ctx.stats.lines++;
    const m = obj(raw);
    if (!m) {
      ctx.stats.invalid++;
      continue;
    }
    const ts = str(m.timestamp);
    if (!s.startedAt && ts) s.startedAt = ts;
    const text = textOf(m.content).trim();
    if (m.type === "user") {
      if (text) s.events.push({ kind: "user", text: text.slice(0, MAX_USER_TEXT), ts });
    } else if (m.type === "gemini") {
      if (text) s.events.push({ kind: "assistant", text: text.slice(0, MAX_ASSISTANT_TEXT), ts });
      if (!Array.isArray(m.toolCalls)) continue;
      for (const rawCall of m.toolCalls) {
        const tc = obj(rawCall);
        const name = str(tc?.name);
        if (!tc || !name) continue;
        const id = str(tc.id) ?? `g-${n}`;
        n++;
        const args = obj(tc.args) ?? {};
        const ev: SessionEvent = { kind: "tool_call", id, rawTool: name.slice(0, 100), tool: normTool(name).slice(0, 100), ts };
        const cmd = str(args.command);
        if (cmd) ev.command = cmd.slice(0, 4000);
        const p = str(args.file_path) ?? str(args.absolute_path) ?? str(args.path);
        if (p) ev.path = p.slice(0, 1000);
        s.events.push(ev);
        const status = str(tc.status);
        if (status === undefined && tc.result === undefined && tc.resultDisplay === undefined) continue;
        const out = resultText(tc);
        const rejected = status === "cancelled";
        const m2 = /Exit Code: (\d{1,3})\b/i.exec(out.slice(0, 4000));
        const exitCode = m2 ? Number(m2[1]) : undefined;
        s.events.push({
          kind: "tool_result",
          id,
          isError: rejected || status === "error" || (exitCode !== undefined && exitCode !== 0),
          exitCode,
          output: clip(out),
          outputLen: out.length,
          rejected,
          ts,
        });
      }
    } else if (m.type !== "info" && m.type !== "error" && m.type !== "warning") {
      noteUnknown(ctx.stats, m.type);
    }
  }
  return s.events.length ? s : null;
}
