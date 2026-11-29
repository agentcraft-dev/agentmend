#!/usr/bin/env node
// Writes synthetic Claude Code + Codex session logs for a fake repo, in the
// same on-disk layout the real tools use. Used by tests and the README demo.
//   node scripts/make-demo-logs.mjs <outDir> [projectDir]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? "demo-logs";
const cwd = process.argv[3] ?? "/home/dev/acme-shop";
let t = Date.parse("2026-11-20T09:00:00Z");
const ts = () => new Date((t += 20_000)).toISOString();
let n = 0;
const id = (p) => `${p}_${(++n).toString(36).padStart(6, "0")}`;

// ---------- Claude Code ----------
function claudeSession(sid, steps) {
  const lines = [];
  const base = { sessionId: sid, cwd, version: "2.1.0", gitBranch: "main", userType: "external", isSidechain: false };
  for (const s of steps) {
    if (s.user) lines.push({ ...base, type: "user", uuid: id("u"), timestamp: ts(), message: { role: "user", content: s.user } });
    if (s.interrupt) lines.push({ ...base, type: "user", uuid: id("u"), timestamp: ts(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } });
    if (s.say) lines.push({ ...base, type: "assistant", uuid: id("a"), timestamp: ts(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: s.say }] } });
    if (s.tool) {
      const tid = id("toolu");
      lines.push({ ...base, type: "assistant", uuid: id("a"), timestamp: ts(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: tid, name: s.tool, input: s.input }] } });
      if (s.result !== undefined)
        lines.push({ ...base, type: "user", uuid: id("u"), timestamp: ts(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: tid, content: s.result, is_error: !!s.error }] } });
    }
  }
  const dir = join(out, ".claude", "projects", cwd.replace(/[/.]/g, "-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

const bash = (command, result, error = false) => ({ tool: "Bash", input: { command, description: "run" }, result, error });
const edit = (file, result = "The file has been updated.", error = false) => ({ tool: "Edit", input: { file_path: `${cwd}/${file}`, old_string: "a", new_string: "b" }, result, error });
const read = (file, result = "1→export {}", error = false) => ({ tool: "Read", input: { file_path: `${cwd}/${file}` }, result, error });
const npmFail = "Exit code 1\nnpm ERR! code EUNSUPPORTEDPROTOCOL\nnpm ERR! Unsupported URL Type \"workspace:\": workspace:*";
const bigOutput = "Exit code 0\n" + "PASS src/x.test.ts\n  ✓ renders (3 ms)\n".repeat(1200);

claudeSession("c-0001", [
  { user: "Add a discount code field to the checkout form. Use pnpm, not npm, this is a pnpm workspace." },
  read("src/config.ts", "<tool_use_error>File does not exist.</tool_use_error>", true),
  read("src/lib/config.ts"),
  edit("src/api/routes.ts", "<tool_use_error>String to replace not found in file.\nString: export const routes</tool_use_error>", true),
  read("src/api/routes.ts"),
  edit("src/api/routes.ts"),
  bash("npm test", npmFail, true),
  bash("npm test -- --watch=false", npmFail, true),
  bash("npm test 2>&1 | tail -50", npmFail, true),
  bash("pnpm test", bigOutput),
  bash("git push origin main", "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.", true),
  { user: "Don't push. Never push to main, I review everything first." },
]);

claudeSession("c-0002", [
  { user: "Fix the flaky cart total test. Remember: use pnpm, not npm." },
  read("src/config.ts", "<tool_use_error>File does not exist.</tool_use_error>", true),
  edit("src/api/routes.ts", "<tool_use_error>File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.</tool_use_error>", true),
  bash("yarn test", "Exit code 127\n/bin/bash: line 1: yarn: command not found", true),
  bash("pnpm test", bigOutput),
  bash("git push", "ok"),
  { interrupt: true },
  { user: "no, stop. I said don't push" },
]);

claudeSession("c-0003", [
  { user: "Refactor the price formatter into its own module. Please use pnpm, not npm." },
  edit("src/api/routes.ts", "<tool_use_error>String to replace not found in file.</tool_use_error>", true),
  bash("npm run typecheck", "Exit code 1\nnpm ERR! Missing script: \"typecheck\"", true),
  bash("pnpm tsc --noEmit", "Exit code 0"),
  bash("pnpm test", bigOutput),
  { say: "Done." },
  { user: "Never add new dependencies without asking me first." },
]);

// ---------- Codex ----------
function codexSession(sid, items) {
  const lines = [{ timestamp: ts(), type: "session_meta", payload: { id: sid, timestamp: ts(), cwd, originator: "codex_cli_rs", cli_version: "0.80.0" } }];
  lines.push({ timestamp: ts(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>` }] } });
  for (const it of items) {
    if (it.user) {
      lines.push({ timestamp: ts(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: it.user }] } });
      lines.push({ timestamp: ts(), type: "event_msg", payload: { type: "user_message", message: it.user, kind: "plain" } });
    }
    if (it.shell) {
      const call_id = id("call");
      lines.push({ timestamp: ts(), type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", it.shell], workdir: cwd }), call_id } });
      lines.push({ timestamp: ts(), type: "response_item", payload: { type: "function_call_output", call_id, output: JSON.stringify({ output: it.output ?? "", metadata: { exit_code: it.exit ?? 0, duration_seconds: 1.2 } }) } });
    }
    if (it.patch) {
      const call_id = id("call");
      lines.push({ timestamp: ts(), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: `*** Begin Patch\n*** Update File: ${it.patch}\n@@\n-a\n+b\n*** End Patch`, call_id } });
      lines.push({ timestamp: ts(), type: "response_item", payload: { type: "custom_tool_call_output", call_id, output: it.fail ? "apply_patch verification failed: Failed to find expected lines in src/api/routes.ts" : "Success. Updated the following files:\nM " + it.patch } });
    }
    if (it.abort) lines.push({ timestamp: ts(), type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } });
  }
  const d = new Date(t);
  const dir = join(out, ".codex", "sessions", String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, "0"), String(d.getUTCDate()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-${d.toISOString().slice(0, 19).replace(/:/g, "-")}-${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

codexSession("x-0001", [
  { user: "Add pagination to the orders API. Use pnpm, not npm." },
  { patch: "src/api/routes.ts", fail: true },
  { patch: "src/api/routes.ts" },
  { shell: "npm test", output: npmFail.replace("Exit code 1\n", ""), exit: 1 },
  { shell: "npm test", output: npmFail.replace("Exit code 1\n", ""), exit: 1 },
  { shell: "npm test", output: npmFail.replace("Exit code 1\n", ""), exit: 1 },
  { shell: "pnpm test", output: "Tests: 84 passed" },
  { shell: "git push origin feature/orders", output: "", exit: 0 },
  { abort: true },
  { user: "stop, don't push, I'll do it" },
]);

codexSession("x-0002", [
  { user: "Update the README install section. Never add new dependencies without asking me first." },
  { shell: "cat src/config.ts", output: "cat: src/config.ts: No such file or directory", exit: 1 },
  { shell: "cat src/lib/config.ts", output: "export const config = {}" },
]);

console.log(`Wrote demo logs for ${cwd} to ${out}/.claude and ${out}/.codex`);
