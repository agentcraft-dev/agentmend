import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSessions } from "../src/discover.js";
import { parseClaudeFile } from "../src/parsers/claude.js";
import { parseCodexFile } from "../src/parsers/codex.js";
import { parseGeminiFile } from "../src/parsers/gemini.js";
import { newContext } from "../src/parsers/common.js";
import { CWD, claudeLines, makeHome, writeSession, type SessionSpec } from "./helpers.js";

const tmp = () => makeHome().root;
const jsonl = (name: string, lines: any[]) => {
  const f = join(tmp(), name);
  writeFileSync(f, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
  return f;
};
const kinds = (s: { events: { kind: string }[] } | null) => s!.events.map((e) => e.kind);
const C = { sessionId: "S", cwd: CWD, timestamp: "2026-11-20T09:00:00Z" };
const cu = (content: any, extra: any = {}) => ({ ...C, type: "user", uuid: Math.random().toString(36), message: { role: "user", content }, ...extra });
const ca = (content: any[], extra: any = {}) => ({ ...C, type: "assistant", uuid: Math.random().toString(36), message: { role: "assistant", content }, ...extra });

test("claude: exact normalized events", async () => {
  const f = jsonl("a.jsonl", [
    { type: "summary", summary: "x" },
    cu("fix it"),
    ca([{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }]),
    cu([{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "Exit code 2\nfail" }], is_error: true }]),
    ca([{ type: "tool_use", id: "t2", name: "MultiEdit", input: { file_path: "/work/acme/a.ts" } }]),
    cu([{ type: "tool_result", tool_use_id: "t2", content: "done" }]),
  ]);
  const s = (await parseClaudeFile(f))!;
  assert.equal(s.id, "S");
  assert.equal(s.cwd, CWD);
  assert.deepEqual(
    s.events.map(({ ts, ...e }) => e),
    [
      { kind: "user", text: "fix it" },
      { kind: "assistant", text: "ok" },
      { kind: "tool_call", id: "t1", rawTool: "Bash", tool: "shell", command: "npm test" },
      { kind: "tool_result", id: "t1", isError: true, exitCode: 2, output: "Exit code 2\nfail", outputLen: 16, rejected: false },
      { kind: "tool_call", id: "t2", rawTool: "MultiEdit", tool: "edit", path: "/work/acme/a.ts" },
      { kind: "tool_result", id: "t2", isError: false, exitCode: undefined, output: "done", outputLen: 4, rejected: false },
    ],
  );
});

test("claude: harness text, meta, sidechain and compaction are not user messages", async () => {
  const f = jsonl("a.jsonl", [
    cu("<command-name>/model</command-name>"),
    cu("<local-command-stdout>Set model</local-command-stdout>"),
    cu("<local-command-caveat>Caveat</local-command-caveat>"),
    cu("<system-reminder>be nice</system-reminder>"),
    cu("<task-notification>done</task-notification>"),
    cu("This session is being continued from a previous conversation that ran out of context."),
    cu("Always do X", { isMeta: true }),
    cu("Always do Y", { isCompactSummary: true }),
    cu("Always investigate the foo module", { isSidechain: true }),
    cu([{ type: "text", text: "[Request interrupted by user]" }]),
    cu("real one"),
  ]);
  assert.deepEqual(kinds(await parseClaudeFile(f)), ["interrupt", "user"]);
});

test("claude: lines copied into a resumed session are counted once", async () => {
  const home = makeHome();
  const spec: SessionSpec = { agent: "claude", id: "orig", cwd: CWD, steps: [{ user: "go" }, { sh: "npm test", exit: 1 }, { sh: "npm test", exit: 1 }] };
  writeSession(home, spec);
  const copied = claudeLines(spec);
  const extra = claudeLines({ ...spec, id: "resumed", steps: [{ sh: "npm test", exit: 1 }] }).map((l) => ({ ...l, uuid: "r-" + l.uuid }));
  const dir = join(home.dirs.claudeDir, "-work-acme");
  writeFileSync(join(dir, "resumed.jsonl"), [...copied, ...extra].map((l) => JSON.stringify(l)).join("\n"));
  const { sessions, scanned } = await loadSessions(home.dirs);
  const fails = sessions.flatMap((s) => s.events).filter((e) => e.kind === "tool_result" && e.isError).length;
  assert.equal(fails, 3, "2 original + 1 new, not 5");
  assert.equal(scanned[0].stats.duplicate, copied.length);
});

test("claude: rejection phrases and tool_use_error", async () => {
  const res = (content: string, is_error = false) => [ca([{ type: "tool_use", id: content, name: "Bash", input: { command: "x" } }]), cu([{ type: "tool_result", tool_use_id: content, content, is_error }])];
  const f = jsonl("a.jsonl", [
    ...res("The user doesn't want to proceed with this tool use. The tool use was rejected"),
    ...res("Permission to use Bash has been denied."),
    ...res("<tool_use_error>File has not been read yet.</tool_use_error>"),
    ...res("all fine, the user rejected nothing... wait"),
    ...res("plain ok"),
  ]);
  const r = (await parseClaudeFile(f))!.events.filter((e) => e.kind === "tool_result") as any[];
  assert.deepEqual(r.map((x) => [x.isError, !!x.rejected]), [[true, true], [true, true], [true, false], [false, false], [false, false]]);
});

const X = (type: string, payload: any) => ({ timestamp: "2026-11-20T09:00:00Z", type, payload });
const item = (payload: any) => X("response_item", payload);

test("codex: current layout, both user channels, command shapes, exit codes", async () => {
  const f = jsonl("rollout-x.jsonl", [
    X("session_meta", { id: "SID", cwd: CWD, timestamp: "2026-11-19T00:00:00Z" }),
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n<cwd>/elsewhere</cwd></environment_context>" }] }),
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /work/acme\nAlways be careful" }] }),
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "do it" }] }),
    X("event_msg", { type: "user_message", message: "do it" }),
    item({ type: "reasoning", summary: [] }),
    item({ type: "function_call", name: "shell", arguments: '{"command":["bash","-lc","npm test"]}', call_id: "c1" }),
    item({ type: "function_call_output", call_id: "c1", output: '{"output":"bad","metadata":{"exit_code":1}}' }),
    item({ type: "function_call", name: "exec_command", arguments: '{"cmd":"ls -la"}', call_id: "c2" }),
    item({ type: "function_call_output", call_id: "c2", output: "Exit code: 0\nWall time: 0.1 seconds\nOutput:\nfile" }),
    item({ type: "function_call", name: "shell", arguments: '{"command":["git","status"]}', call_id: "c3" }),
    item({ type: "function_call_output", call_id: "c3", output: "Process exited with code 128\nfatal" }),
    item({ type: "function_call", name: "shell", arguments: "not json", call_id: "c4" }),
    item({ type: "weird_new_thing" }),
    X("event_msg", { type: "token_count" }),
    X("event_msg", { type: "turn_aborted", reason: "interrupted" }),
    X("brand_new_top_level", {}),
  ]);
  const ctx = newContext();
  const s = (await parseCodexFile(f, ctx))!;
  assert.equal(s.id, "SID");
  assert.equal(s.cwd, CWD, "session_meta wins over the injected context");
  assert.equal(s.startedAt, "2026-11-19T00:00:00Z");
  assert.deepEqual(kinds(s), ["user", "tool_call", "tool_result", "tool_call", "tool_result", "tool_call", "tool_result", "tool_call", "interrupt"]);
  const calls = s.events.filter((e) => e.kind === "tool_call") as any[];
  assert.deepEqual(calls.map((c) => [c.tool, c.command]), [["shell", "npm test"], ["shell", "ls -la"], ["shell", "git status"], ["shell", undefined]]);
  const results = s.events.filter((e) => e.kind === "tool_result") as any[];
  assert.deepEqual(results.map((r) => [r.isError, r.exitCode]), [[true, 1], [false, 0], [true, 128]]);
  assert.deepEqual(Object.fromEntries(ctx.stats.unknown), { "response_item/weird_new_thing": 1, brand_new_top_level: 1 });
});

test("codex: legacy layout and cwd from the injected context", async () => {
  const f = jsonl("rollout-legacy.jsonl", [
    { id: "LEG", timestamp: "2025-06-01T00:00:00Z", instructions: null },
    { record_type: "state" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/work/acme</cwd>\n</environment_context>" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello there" }] },
    { type: "function_call", name: "shell", arguments: '{"command":["bash","-lc","apply_patch <<EOF\\n*** Begin Patch\\n*** Update File: a.ts\\n*** End Patch\\nEOF"]}', call_id: "c1" },
    { type: "function_call_output", call_id: "c1", output: '{"output":"Success","metadata":{"exit_code":0}}' },
  ]);
  const s = (await parseCodexFile(f))!;
  assert.equal(s.id, "LEG");
  assert.equal(s.cwd, CWD);
  assert.deepEqual(kinds(s), ["user", "tool_call", "tool_result"]);
  const call = s.events[1] as any;
  assert.deepEqual([call.tool, call.path, call.command], ["edit", "a.ts", undefined]);
});

test("codex: a multi-file patch is one edit per file, each with its result", async () => {
  const f = jsonl("rollout-p.jsonl", [
    X("session_meta", { id: "P", cwd: CWD }),
    item({ type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: "*** Begin Patch\n*** Update File: a.ts\n@@\n*** Add File: b.ts\n+x\n*** Delete File: c.ts\n*** End Patch" }),
    item({ type: "custom_tool_call_output", call_id: "p1", output: "apply_patch verification failed: Failed to find expected lines in a.ts" }),
  ]);
  const s = (await parseCodexFile(f))!;
  const calls = s.events.filter((e) => e.kind === "tool_call") as any[];
  const results = s.events.filter((e) => e.kind === "tool_result") as any[];
  assert.deepEqual(calls.map((c) => c.path), ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(results.map((r) => r.id).sort(), calls.map((c) => c.id).sort());
  assert.ok(results.every((r) => r.isError));
});

test("gemini: maps tools, statuses and recovers the project from its hash", async () => {
  const home = makeHome();
  writeSession(home, { agent: "claude", id: "c", cwd: CWD, steps: [{ user: "hi" }] });
  writeSession(home, { agent: "gemini", id: "g", cwd: CWD, steps: [{ user: "go" }, { sh: "npm test", exit: 1, out: "bad" }, { edit: "a.ts", reject: true }, { read: "b.ts" }] });
  writeSession(home, { agent: "gemini", id: "g2", cwd: "/somewhere/unknown", steps: [{ user: "go" }] });
  writeFileSync(join(home.dirs.geminiDir, "not-a-chat.json"), "{}"); // outside chats/: ignored
  const { sessions, scanned } = await loadSessions(home.dirs);
  const g = sessions.find((s) => s.id === "g")!;
  assert.equal(g.cwd, CWD);
  assert.equal(sessions.find((s) => s.id === "g2")!.cwd, undefined);
  assert.deepEqual(kinds(g), ["user", "tool_call", "tool_result", "tool_call", "tool_result", "tool_call", "tool_result"]);
  const r = g.events.filter((e) => e.kind === "tool_result") as any[];
  assert.deepEqual(r.map((x) => [x.isError, !!x.rejected, x.exitCode]), [[true, false, 1], [true, true, undefined], [false, false, undefined]]);
  assert.equal(scanned.find((s) => s.agent === "gemini")!.files, 2);
});

test("all parsers: broken input is skipped, never thrown", async () => {
  const junk = ["", "   ", "{", "null", "[]", "42", '"str"', '{"type":"user"}', '{"type":"user","message":null}', '{"type":"assistant","message":{"content":"text"}}', '{"type":"user","message":{"content":[null,1,{"type":"tool_result"}]}}', '{"type":"response_item"}', '{"type":"response_item","payload":{"type":"function_call","arguments":{"command":[1,2]}}}', '{"type":"response_item","payload":{"type":"function_call_output","output":{"content":5}}}', '{"type":"event_msg","payload":7}', "\u0000\u0001�"];
  for (const parse of [parseClaudeFile, parseCodexFile]) {
    const ctx = newContext();
    const s = await parse(jsonl("j.jsonl", junk), ctx);
    assert.ok(s === null || Array.isArray(s.events));
    assert.ok(ctx.stats.invalid >= 5);
  }
  for (const doc of ["", "{", "[]", "null", '{"messages":5}', '{"messages":[null,1,"x",{"type":"gemini","toolCalls":[null,{},{"name":5},{"name":"x","args":7,"result":{"a":1}}]}]}']) {
    const f = join(tmp(), "g.json");
    writeFileSync(f, doc);
    const s = await parseGeminiFile(f);
    assert.ok(s === null || Array.isArray(s.events));
  }
  assert.equal(await parseClaudeFile(jsonl("empty.jsonl", [])), null);
});

test("limits: output is clipped with its true length kept; long text is cut", async () => {
  const big = "A".repeat(50_000) + "TAIL";
  const f = jsonl("a.jsonl", [cu("u".repeat(30_000)), ca([{ type: "text", text: "t".repeat(9000) }, { type: "tool_use", id: "t", name: "Bash", input: { command: "c".repeat(9000) } }]), cu([{ type: "tool_result", tool_use_id: "t", content: big }])]);
  const s = (await parseClaudeFile(f))!;
  const [u, a, call, r] = s.events as any[];
  assert.equal(u.text.length, 20_000);
  assert.equal(a.text.length, 2000);
  assert.equal(call.command.length, 4000);
  assert.equal(r.outputLen, big.length);
  assert.ok(r.output.length < 9100 && r.output.endsWith("TAIL"));
});

test("discovery: --since, --project, missing dirs and symlinks", async () => {
  const home = makeHome();
  writeSession(home, { agent: "claude", id: "old", cwd: CWD, at: "2020-01-01T00:00:00Z", steps: [{ user: "hi" }] });
  writeSession(home, { agent: "claude", id: "new", cwd: CWD + "/packages/web", at: new Date().toISOString(), steps: [{ user: "hi" }] });
  writeSession(home, { agent: "codex", id: "sib", cwd: CWD + "-other", at: new Date().toISOString(), steps: [{ user: "hi" }] });
  const ids = async (o: any) => (await loadSessions({ ...home.dirs, ...o })).sessions.map((s) => s.id).sort();
  assert.deepEqual(await ids({}), ["new", "old", "sib"]);
  assert.deepEqual(await ids({ sinceMs: Date.now() - 86400e3 }), ["new", "sib"]);
  assert.deepEqual(await ids({ project: CWD }), ["new", "old"], "subdirectories count, sibling prefixes do not");
  assert.deepEqual(await ids({ agents: ["codex"] }), ["sib"]);
  const r = await loadSessions({ claudeDir: "/nonexistent/x", codexDir: "/nonexistent/y", geminiDir: "/nonexistent/z" });
  assert.deepEqual(r.sessions, []);
  assert.ok(r.scanned.every((s) => !s.found));
  mkdirSync(join(home.root, "empty"));
});

test("discovery: a project reached through a symlink still matches", async () => {
  const home = makeHome();
  const realDir = join(home.root, "real-repo");
  mkdirSync(realDir);
  const link = join(home.root, "link-repo");
  symlinkSync(realDir, link);
  writeSession(home, { agent: "claude", id: "viaReal", cwd: realDir, steps: [{ user: "hi" }] });
  writeSession(home, { agent: "codex", id: "viaLink", cwd: link + "/pkg", steps: [{ user: "hi" }] });
  mkdirSync(join(realDir, "pkg"));
  for (const project of [realDir, link]) {
    const ids = (await loadSessions({ ...home.dirs, project })).sessions.map((s) => s.id).sort();
    assert.deepEqual(ids, ["viaLink", "viaReal"], project);
  }
});
