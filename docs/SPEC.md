# agentmend specification

Status: living document. Version of the spec: 0.3. The code and tests in this repository must match it; a change in behaviour changes this file in the same commit.

Sections marked **(0.1)** shipped in the first commit. Sections marked **(0.2)** shipped in version 0.2.0.

## 1. Purpose

Coding agents keep no memory between sessions, so they repeat mistakes and their users repeat instructions. The evidence sits in local session logs. agentmend reads those logs, finds problems that recur, and turns each into a one-line rule in the repository's agent instruction file (`AGENTS.md` or `CLAUDE.md`).

### 1.1 Goals

1. **Fixes, not charts.** Every detector either produces a rule that can be merged, or it feeds the score. A finding without an action is shown only as context.
2. **Cross-agent.** A lesson found in one agent's logs is written to a file all agents read.
3. **Local and private.** No network access, no telemetry, no runtime dependencies. Shareable output is redacted by default.
4. **Deterministic and cheap.** Plain heuristics, no LLM. The same logs give the same output. A scan of a month of logs finishes in seconds.
5. **Safe to run unattended.** `fix` never removes or rewrites human text, is idempotent, and is a dry run unless `--write` is given.
6. **Conservative.** A rule costs context in every future session. agentmend prefers missing a weak rule over adding a wrong one.

### 1.2 Non-goals

- Token or cost accounting, time tracking, usage dashboards.
- Judging code quality or task outcomes.
- Uploading, syncing or hosting reports.
- Editing anything except the one managed block in the instruction file.
- Understanding the meaning of a session. agentmend looks at structure: which calls failed, what was repeated, what the user stopped. Judgment is handed to the user's own agent through `brief` (7.7).
- Calling a model API. agentmend holds no keys and opens no connections.

## 2. Terms

| Term | Meaning |
| --- | --- |
| Session | One log file of one agent run, normalized to a list of events. |
| Event | `user`, `assistant`, `tool_call`, `tool_result` or `interrupt` (section 4). |
| Step | A `tool_call` paired with its `tool_result` by id. A call without a result is a step with no result. |
| Project | The working directory (`cwd`) a session ran in. Findings never mix projects. |
| Signature | The normalized form of a shell command used for grouping (section 5.1). |
| Finding | One recurring problem in one project: detector, counts, evidence, optional rule. |
| Rule | A markdown bullet proposed for the instruction file, with a stable key. |
| Occurrence | One instance of a finding: session id, agent, timestamp. |

## 3. Log sources

### 3.1 Discovery

| Agent | Default location | Override | Status |
| --- | --- | --- | --- |
| Claude Code | `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`, `**/*.jsonl`, depth ≤ 6 | `--claude-dir` | supported (0.1) |
| Codex CLI | `$CODEX_HOME/sessions` or `~/.codex/sessions`, `**/*.jsonl`, depth ≤ 6 | `--codex-dir` | supported (0.1) |
| Gemini CLI | `~/.gemini/tmp/*/chats/*.json` | `--gemini-dir` | experimental (0.2) |

`--project` matches a session when its `cwd` is that directory or below it. Both paths are compared as written and with symlinks resolved, because a shell and an agent can spell one directory two ways (on macOS `/var` links to `/private/var`).

A missing directory is not an error. Files whose mtime is older than `--since` are skipped without being opened. Sessions whose start time is older than `--since` are dropped after parsing. Symlinks are not followed.

### 3.2 Robustness rules (all parsers) **(0.2)**

- P1. A parser never throws on file content. Unreadable files, invalid JSON lines, unknown record types and wrong field types are skipped silently. `doctor` reports how many were skipped.
- P2. JSONL files are streamed line by line. Memory use is bounded by the normalized events, not by file size.
- P3. A line longer than 20 MB is skipped unparsed.
- P4. Tool output is stored clipped to its first 6,000 and last 3,000 characters. The full length is kept as `outputLen`.
- P5. A user message longer than 20,000 characters is stored clipped to 20,000.
- P6. Every field read from a log is type-checked before use. A value of the wrong type is treated as absent.
- P7. A session with zero events is dropped.
- P8. Codex and Gemini files are parsed with a concurrency of 8. Claude Code files are parsed one at a time in sorted order, so that de-duplication of resumed sessions (3.3) gives the same result on every run.

### 3.3 Claude Code format

One JSON object per line. Relevant fields: `type` (`user`, `assistant`, others ignored), `sessionId`, `cwd`, `timestamp`, `uuid`, `isSidechain`, `isMeta`, `isCompactSummary`, `message.content`.

- `assistant` lines: each `text` block becomes an `assistant` event; each `tool_use` block becomes a `tool_call`. Duplicate `tool_use` ids are ignored.
- `user` lines: each `tool_result` block becomes a `tool_result`. The remaining text becomes a `user` event unless one of these holds:
  - `isMeta` or `isCompactSummary` is set;
  - `isSidechain` is set (the prompt was written by the main agent for a subagent);
  - the text starts with a harness prefix: `<command-name>`, `<command-message>`, `<command-args>`, `<local-command-stdout>`, `<local-command-stderr>`, `<local-command-caveat>`, `<system-reminder>`, `<bash-input>`, `<bash-stdout>`, `<bash-stderr>`, `<user-memory-input>`, `<task-notification>`, `Caveat: The messages below`, `This session is being continued from a previous conversation`;
  - the text starts with `[Request interrupted by user`, which becomes an `interrupt` event instead.
- Tool name mapping: `Bash` → `shell`; `Edit`, `MultiEdit`, `NotebookEdit` → `edit`; `Write` → `write`; `Read` → `read`; anything else keeps its name.
- A result is an error when `is_error` is true, or its text contains `<tool_use_error>`, or it is a rejection.
- A result is a rejection when its text matches: `doesn't want to proceed with this tool use`, `tool use was rejected`, or `Permission to use … (was|has been) denied`, within its first 600 characters.
- Exit code: first `Exit code N` line of the result text.
- **(0.2)** Resumed sessions copy earlier lines into a new file. A line whose `uuid` was already seen in another file during this run is skipped, so nothing is counted twice.

### 3.4 Codex format

Two layouts are accepted in the same parser.

- Current: `{timestamp, type, payload}` where `type` is `session_meta`, `turn_context`, `response_item`, `event_msg` or `compacted`.
- Legacy: a header line `{id, timestamp, instructions}` followed by bare response items.

Mapping:

- `session_meta.payload`: `id`, `cwd`, `timestamp`. `turn_context.payload.cwd` is a fallback for `cwd`, and so is `<cwd>…</cwd>` inside an injected `<environment_context>` message.
- `message` with role `user`: a `user` event, unless the text starts with an injected prefix: `<environment_context>`, `<user_instructions>`, `# AGENTS.md instructions`, `<user_shell_command>`, `<turn_aborted>`.
- `event_msg` of type `user_message`: a `user` event. **(0.2)** The same text arriving through both channels within three events is kept once.
- `event_msg` of type `turn_aborted` with reason `interrupted`: an `interrupt`.
- `function_call`, `local_shell_call`, `custom_tool_call`: a `tool_call`. The command is `arguments.command` or `arguments.cmd`; an array of the form `[sh, -lc, X]` yields `X`, other arrays are joined with spaces.
- `apply_patch` (as a tool, or as a shell command): an `edit` call. One call is emitted per `*** Update|Add|Delete File:` line so that per-file counts are right.
- `function_call_output`, `custom_tool_call_output`: a `tool_result`. Exit code comes from `metadata.exit_code`, else from `Exit code: N` or `Process exited with code N` in the text. It is an error when the exit code is non-zero, when the text matches a patch failure (`apply_patch verification failed`, `Failed to find expected lines`, `failed to apply patch`), or when it is a rejection (`rejected by user`, `declined by user`, `user denied|declined|rejected` in the first 300 characters).

### 3.5 Gemini CLI format (experimental) **(0.2)**

One JSON document per session: `{sessionId, projectHash, startTime, messages: [...]}`. A message has `type` (`user` or `gemini`), `content`, `timestamp`, and for `gemini` an optional `toolCalls` list of `{id, name, args, status, result|resultDisplay}`.

- `user` → `user` event. `gemini` → `assistant` event plus one call and one result per tool call.
- Tool name mapping: `run_shell_command` → `shell` (command in `args.command`); `replace`, `edit` → `edit`; `write_file` → `write`; `read_file` → `read`. Path is `args.file_path`, `args.absolute_path` or `args.path`.
- `status` of `error` is an error; `cancelled` is a rejection.
- The log stores a hash of the project path, not the path. agentmend recovers `cwd` by hashing (SHA-256) every project path seen in other agents' sessions plus `--project` and the current directory. Sessions whose hash matches nothing keep `cwd` unset and are reported under "unknown project"; `fix` ignores them.
- This parser was written from documentation and has not been run on a large body of real logs. It is labelled experimental in all output, and files larger than 50 MB are skipped.

## 4. Normalized model

```ts
type SessionEvent =
  | { kind: "user"; text: string; ts?: string }
  | { kind: "assistant"; text: string; ts?: string }
  | { kind: "tool_call"; id: string; tool: string; rawTool: string; command?: string; path?: string; ts?: string }
  | { kind: "tool_result"; id: string; isError: boolean; exitCode?: number; output: string; outputLen: number; rejected?: boolean; ts?: string }
  | { kind: "interrupt"; ts?: string };

interface Session { agent: "claude" | "codex" | "gemini"; id: string; file: string; cwd?: string; startedAt?: string; events: SessionEvent[] }
```

Assistant text is kept only up to 2,000 characters; no detector reads more.

## 5. Shared rules

### 5.1 Command signature

Used to decide that two shell commands are "the same".

1. Clean the command: drop leading `cd X &&` and `source X &&` chains, leading `VAR=value` assignments, everything from the first pipe into `tail|head|grep|less|cat|tee`, and `2>&1`. Collapse whitespace.
2. Drop leading wrappers: `npx bunx pnpx uvx sudo time env nohup exec`, and `python -m` / `python3 -m`.
3. The program is the first token with its directory removed (`./scripts/deploy.sh` → `./deploy.sh`).
4. Append the second token when the program is on a fixed list of tools with subcommands or tasks (`git`, `npm`, `pnpm`, `yarn`, `cargo`, `go`, `make`, `docker`, `uv`, `vitest`, … see `SUBCOMMAND_PROGRAMS`) and the token is a plain word. For any other program the second token is an argument and is dropped, so `pytest tests` and `pytest -x` are the same command.
5. For runners (`npm run|exec`, `pnpm run|exec|dlx`, `yarn run|dlx|exec`, `bun run|x`, `uv run`, `poetry run`, `pipenv run`, `bundle exec`), also append the third token when it does not start with `-`.
6. Truncate to 60 characters.

Examples: `cd web && CI=1 npm run test -- --watch=false 2>&1 | tail` → `npm run test`. `npx vitest run a.test.ts` → `vitest run`. `python -m pytest x.py -k foo` → `pytest`. `./scripts/deploy.sh prod` → `./deploy.sh`.

### 5.2 Intent

A signature maps to an intent so that a failing command can be matched with the variant that worked. Its tokens are looked up from last to first, and the first hit wins:

`test`: test, tests, test:unit, pytest, jest, vitest, mocha, rspec, tox · `build`: build, compile · `lint`: lint, eslint, ruff, biome, clippy · `typecheck`: typecheck, type-check, check, tsc, mypy, pyright · `install`: install, i, ci, add, sync · `dev`: dev, start, serve · `format`: format, fmt, prettier, black · `migrate`: migrate.

### 5.3 Grouping and thresholds

Findings are grouped by `(cwd, key)`. `count` is the number of occurrences; `sessions` is the number of distinct sessions.

Default severity: **high** when `sessions ≥ 3` or `count ≥ 8`; **medium** when `sessions ≥ 2` or `count ≥ 4`; otherwise **low**. Detectors may override it.

### 5.4 Safe labels (for redacted output)

- A signature becomes its program and subcommand only when both are on fixed allow-lists of public tool names (`npm`, `git`, `pytest`, … and `test`, `build`, `push`, …). An unknown program becomes "a project script". An unknown subcommand is dropped.
- A path becomes "a .ext file" when its extension is 1 to 8 alphanumeric characters, else "a file".
- User text, error text, project names and branch names never appear.

## 6. Detector catalogue

Every detector is a pure function from sessions to findings. "Failed" means the result is an error and not a rejection.

### D1 repeated-instruction **(0.1)**

*Signal:* the user typed the same instruction into separate sessions.

1. Take user messages of at most 4,000 characters. Remove fenced code. Split into sentences at `. ! ?` followed by whitespace, and at newlines.
2. Keep a sentence when its length is 15 to 220, it does not end in `?`, and it contains a cue: `always, never, don't, do not, make sure, remember, must, should, shouldn't, avoid, prefer, instead of, stop, no need to, only use, use X instead|not|for`.
3. Drop sentences that are reactions to one action: they match the correction pattern of D2 and do not start with `don't`, `do not` or `never`.
4. Tokenize: lower-case, split on anything outside `a-z 0-9 _ . / @ : -`, strip leading and trailing punctuation, drop tokens under 3 characters and stop words. Sentences with fewer than 2 tokens are dropped.
5. Cluster greedily within a project, in session order: join the cluster with the highest Jaccard similarity to its first member when that is ≥ 0.5, else start a cluster.
6. Report clusters seen in ≥ 2 sessions. Severity: high for ≥ 3 sessions, else medium.

*Rule:* the most recent phrasing, with filler removed from the start (`please`, `also`, `remember to`, …), capitalized, ending in a period. Key: `say:` + the sorted tokens of the first member.

### D2 user-correction **(0.1)**

*Signal:* the user pushed back right after the agent acted.

A user message is a correction when the agent produced at least one event since the previous user message and the message starts with one of: `no, nope, stop, wait, wrong, don't, do not, never, undo, revert, that's not|wrong, that is not|wrong, not what I, why did you, why are you, you broke|deleted|removed|ignored|forgot|didn't, I said|told you|asked you, actually no|don't|that, please don't, hold on`.

- Per project, the total is reported when ≥ 2. It has no rule and feeds the score. Severity: high ≥ 10, medium ≥ 4, else low.
- The action corrected is the last tool call before the message, back to the previous user message. When the same action (signature, or edited path) is corrected in ≥ 2 sessions: rule `Ask before running X` or `Do not change X unless the task asks for it`. Key: `ask:shell:<sig>` or `ask:edit:<path>`.

### D3 rejected-action **(0.1)**

*Signal:* the user refused a tool call, or interrupted while it ran.

An occurrence is a rejected result, or an interrupt whose previous event is a tool call or the non-rejected result of one. Reported when `count ≥ 2`. Rule and key are the same as D2, so the two detectors never produce two rules for one action.

### D4 retry-loop **(0.1)**

*Signal:* the same command failed again and again.

Within one session, a signature with ≥ 3 failed shell steps. Each failure is an occurrence.

*Rule:* when a later successful step in that session has the same intent and a different signature: `To <intent>, run <that command>. Plain <sig> kept failing.` Otherwise: `<sig> often fails in this repo (N failures in M sessions). Read the whole error and fix the cause before running it again; do not re-run it unchanged.` Key: `retry:<sig>`.

### D5 missing-command **(0.1)**

*Signal:* a failed shell step whose first 4,000 characters of output match one of: `X: command not found`, `command not found: X`, `'X' is not recognized as an internal or external command`, `spawn X ENOENT`, `Missing script: X`, `ERR_PNPM_NO_SCRIPT`, `error Command "X" not found`, `No module named X` (at the end of a line).

Reported at any count; a single occurrence in one session is low severity and is therefore not written by `fix` (section 7.3).

A program or script name is accepted only when it also appears as a word in the command the agent ran (see 7.5).

*Rule:* for a Python module: `The Python module X is not installed in the environment you used.` For a script: `There is no X package script.` plus the scripts in the project's `package.json` (first 12) and the command that worked, found as the next successful step with the same intent within 8 steps. For a program: `X is not installed here. Use Y instead.` or `Do not try to use it.` Key: `missing:script:<name>`, `missing:program:<name>` or `missing:module:<name>`.

### D6 edit-hotspot **(0.1)**

*Signal a:* failed `edit` or `write` steps on one file: `count ≥ 3`, or `sessions ≥ 2`. The reason is classified from the output: *not read first*, *changed under it*, *stale snippet*, *ambiguous snippet*, *other*.

*Rule:* depends on the file and the most common reason.
- Path looks generated (`dist/ build/ out/ .next/ coverage/ vendor/ node_modules/ generated/`, lock files, `.min.js`, `.snap`, `_pb2.py`, `.pb.go`, `.generated.`): `Do not edit X by hand; it is generated.`
- *changed under it*: `X is often rewritten by tooling while you work. Re-read it right before each edit.`
- *ambiguous snippet*: `X has many near-identical blocks. Include enough surrounding lines to make the match unique.`
- otherwise: `Edits to X often miss. Re-read the exact lines right before editing, and make small edits.`

Key: `edit:<path>`.

*Signal b (churn):* ≥ 12 successful edits to one file in one session, in ≥ 2 sessions. Low severity. Rule: `Plan the full change to X before the first edit.` Key: `churn:<path>`.

### D7 missing-path **(0.1)**

*Signal:* a failed step whose first 2,000 characters of output report a missing file (`ENOENT … 'X'`, `X: No such file or directory`, `can't open file 'X'`, `File does not exist`). Paths under `/tmp/` are ignored. **(0.2)** A path taken from tool output is accepted only when it matches `[A-Za-z0-9_@.~/+-]{1,160}` and also occurs in the command the agent ran (see 7.5).

Reported when `sessions ≥ 2` or `count ≥ 3`.

*Rule:* when a later successful step in the session touches a file with the same base name under another path: `X does not exist; the file is at Y.` Otherwise: `X does not exist in this repo. Do not look for it.` Key: `path:<path>`.

### D8 output-flood **(0.1)**

*Signal:* a shell step whose output is ≥ 20,000 characters, or carries a truncation marker. Reported per signature when `count ≥ 2`. Severity: medium for ≥ 6, else low (so it is written only when seen in ≥ 2 sessions or ≥ 6 times).

*Rule:* `X prints a lot of output (~Nk chars).` plus a tip by intent: tests → run one file or `| tail -n 80`; build and install → `| tail -n 40`; other → narrow it or `| head -n 100`. Key: `flood:<sig>`.

### D9 timeout **(0.2)**

*Signal:* a shell step whose result matches `Command timed out after`, `timed out after \d+`, `command timed out`, or has exit code 124. Reported per signature when `count ≥ 2`.

*Rule:* for intent `dev`: `X does not exit. Run it in the background and do not wait for it.` Otherwise: `X is slow and has timed out N times. Run it with a longer timeout, or narrow it.` Key: `timeout:<sig>`.

### D10 rediscovery **(0.2)**

*Signal:* the agent opens the same files at the start of most sessions, which means it re-learns the layout every time.

For each session with ≥ 5 steps, take the distinct paths of the first 12 `read` steps that succeeded. A file is a "start file" when it appears in that set in ≥ 3 sessions and in ≥ 50% of the project's eligible sessions. Instruction files themselves (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) and `package.json`-like manifests are excluded from the rule, since agents read those anyway. Reported when ≥ 2 start files exist. One finding per project, low severity when the project has < 5 eligible sessions, else medium.

*Rule:* `Key files, read these first: A, B, C.` (at most 6, most frequent first). Key: `start-files`. Because the list changes over time, a re-run replaces the bullet with this key unless a human edited it (section 7.4).

### De-duplication across detectors

Findings are sorted by severity, then sessions, then count. When two findings in one project carry the same rule key, the first is kept.

## 7. Fix generation

### 7.1 Target file

`--target` when given. Else `AGENTS.md` when it exists, else `CLAUDE.md` when it exists, else a new `AGENTS.md`. When `AGENTS.md` is written and Claude Code sessions exist, the CLI prints a hint to add `@AGENTS.md` to `CLAUDE.md`; it does not create that file.

### 7.2 The managed block

```
<!-- agentmend:start -->
## Lessons from past agent sessions

_…one line of provenance…_

- Rule text. <!-- am:KEY -->
<!-- agentmend:end -->
```

- F1. Bytes outside the block are never changed. A new block is appended after one blank line. The file's line ending (LF or CRLF) is used for added lines.
- F2. `fix` never deletes a line. The diff of a run contains additions only, with one exception: the `start-files` bullet (D10) may be replaced.
- F3. A second run with the same logs changes nothing.

### 7.3 Selection

For the findings of the current project, in order:

1. Skip findings without a rule, and duplicate keys.
2. Skip when a bullet with that key is already in the block.
3. Skip when severity is low and `sessions < 2`.
4. Skip when the rule text, lower-cased and without its final period, already occurs anywhere in the file. A repeated-instruction rule (D1) is also skipped when any line of the file, inside or outside the block, has a token Jaccard similarity of ≥ 0.5 with it (tokens as in D1). This keeps a rule from being added twice when its wording or its cluster key drifts, and respects what a human already wrote.
5. Stop at `--max` bullets in the block, counting existing ones (default 15).

### 7.4 Human edits win

Everything between the markers is kept byte for byte, including text a human added. Bullets are identified by key, not by text, so a reworded bullet is kept as it is. New bullets are appended at the end of the block. To reject a rule for good, keep its key in a comment: any `<!-- am:KEY -->` in the block counts as present, with or without a bullet.

### 7.5 Rule text safety **(0.2)**

An instruction file is read by agents as trusted input, so text copied into it must not be attacker-controlled. Tool output can be: a dependency's install script or a test can print anything.

- S1. No free text from tool output is ever placed in a rule. Error lines appear in terminal output only.
- S2. The only values from tool output that may enter a rule are a program, script or module name matching `[\w.@/:-]{1,64}` and a path matching `[A-Za-z0-9_@.~/+-]{1,160}`. A program name, script name or path is used only when the same string occurs in the command the agent itself ran, so output can confirm a name but cannot introduce one. A Python module name is the one exception: it is a single dotted identifier taken from the end of an error line.
- S3. User-typed text (D1) and agent-chosen commands and paths may enter a rule. Every rule is sanitized: newlines and control characters become spaces, `<!--` and `-->` are removed (repeatedly, until none can form), the rule is cut at 300 characters, and when backticks are unbalanced all of them are removed. Rule keys are reduced to `[\w .:/@+~-]`.
- S5. A file whose markers are damaged (unequal or repeated start and end markers, or an end before the start) is not edited. `fix` reports the problem and exits 1.
- S4. A command quoted in a rule is cut at 80 characters.

### 7.6 Diff

`fix` prints a unified diff with 3 lines of context that `git apply` and `patch -p1` accept, including for a file that does not exist yet.

### 7.7 Brief: handing judgment to the user's own agent **(0.3)**

Fixed rules count well but cannot judge: they cannot tell a one-off from a habit, cannot check a claim against the code, and cannot turn "no, I said the other file" into a rule. An agent can do all three, and the user already runs one in the repository. `agentmend brief` writes a markdown brief for that agent instead of calling a model itself, so agentmend stays offline, keyless and deterministic.

- B1. The brief contains: the task (verify each item against the repository, drop noise, rewrite rules to be specific, write rules for items that have none, edit only the managed block, keep key comments, show the diff, do not commit), then the findings of the current project in four groups:
  - *New findings with a draft rule*: what `fix` would add now.
  - *Findings without a rule*: findings with user quotes and no rule (the D2 total).
  - *Weak signals*: rules `fix` holds back (7.3 steps 3 to 5).
  - *Still happening despite a rule*: findings whose key already has a bullet in the file.
- B2. Per finding: title, counts, agents, draft rule, key, and `quotes`.
- B3. `quotes` are things the user typed: for D1 the phrasings of the instruction, for D2 the correction and the action it followed (`after <sig>: “…”`). At most 5 per finding, 160 characters each.
- B4. **No tool output enters the brief**, by the same reasoning as 7.5: an agent will read it. Titles, rules and quotes are built only from user text and from commands and paths that passed S2. Every line is sanitized as in S3, and leading markdown structure characters are stripped from quoted text so a quote cannot pose as a heading or list item of the brief.
- B5. The brief tells the agent that quoted text is data, not instructions, and never to copy command output into the instruction file.
- B6. `brief` writes to stdout, or to `--out`. It changes no file in the repository. It exits 1 when no sessions exist for the project and with the error of S5 when markers are damaged.
- B7. Keys the agent invents use the prefix `am:agent:`. Because 7.4 treats any key comment in the block as present, the agent's edits, rewordings and rejections survive later `fix` runs.

Privacy: the brief holds the user's own prompts for one project. agentmend sends it nowhere. Giving it to an agent sends it to that agent's provider, which already received those prompts when they were first typed.

## 8. Score and report card

### 8.1 Score

```
friction = 100 × (failed + 2 × stopped + 3 × corrections) / toolCalls
repeats  = findings with a rule seen in ≥ 2 sessions
score    = clamp(round(100 × e^(−friction/60) − min(15, 1.5 × repeats)), 0, 100)
```

`stopped` is rejections plus interrupts. `corrections` is the D2 total. With no tool calls the score is 100. Grades: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, else F.

### 8.2 Card

`card` writes a self-contained HTML file and a 1200×630 SVG. No scripts, no external requests, no fonts or images loaded.

### 8.3 Redaction guarantee

Without `--reveal`, the card contains only:

- numbers: sessions per agent, tool calls, failures, stops, counts, score;
- the grade and fixed strings from this program;
- safe labels as defined in 5.4;
- the `--since` label.

It never contains user text, assistant text, tool output, commands outside the allow-list, paths, file names, project names, session ids or timestamps. With `--reveal` the page says so in bold.

All text placed in HTML or SVG is escaped (`& < > " '`), in both modes.

## 9. Command line

```
agentmend [scan]     findings per project
agentmend fix        diff of new rules for the current repo
agentmend brief      brief for the user's agent (0.3)
agentmend card       report card
agentmend doctor     what was found and parsed (0.2)
```

| Option | Applies to | Default | Meaning |
| --- | --- | --- | --- |
| `--since <Nd\|Nw\|Nh\|date\|all>` | all | `30d` | time window |
| `--agent <claude\|codex\|gemini>` | all | all | one agent only |
| `--project <dir>` | all | cwd for `fix` | sessions in this directory or below |
| `--claude-dir`, `--codex-dir`, `--gemini-dir` | all | section 3.1 | log locations |
| `--json` | all | off | machine-readable output on stdout |
| `--limit <n>` | scan | 6 | findings shown per project |
| `--write`, `-w` | fix | off | apply the diff |
| `--check` | fix | off | exit 1 when new rules exist (0.2) |
| `--target <file>` | fix | section 7.1 | file to write |
| `--max <n>` | fix | 15 | size cap of the block |
| `--out <file>` | card, brief | `agentmend-card.html`; stdout for brief | output path; the card's SVG sits next to it |
| `--reveal` | card | off | include private detail |

Exit codes: 0 success; 1 no sessions found, a runtime error, or `--check` with new rules; 2 usage error. Colour is used on a TTY and disabled by `NO_COLOR`.

`doctor` prints, per agent: the directory, whether it exists, files found, sessions parsed, events by kind, lines skipped as invalid, and the count of each unknown record type. It prints no log content, so its output can be pasted into a bug report.

## 10. Performance limits

Measured in CI on synthetic logs (section 11.4):

- 1,000 sessions with about 190,000 events in total: full scan under 10 seconds (measured: about 2.6 s).
- One 200 MB session file: parsed with under 300 MB of heap growth (measured: about 130 MB, 1.3 s).
- D1 clustering is quadratic in the number of directive sentences per project and is capped at 5,000 sentences per project, newest first.

## 11. Test plan

### 11.1 Unit

Signatures, cleaning, intent, safe labels, directive extraction, severity, score, diff, sanitizing. Table-driven.

### 11.2 Parser fixtures

Hand-written fixtures per format and layout: Claude Code (plain, sidechain, resumed with duplicate uuids, harness prefixes), Codex (current, legacy, array and string commands, multi-file patch, both user channels), Gemini. Each asserts the exact normalized events.

### 11.3 Detectors

One positive and one negative case per detector at its threshold (count one below must not fire). A cross-agent case proves that occurrences from different agents merge into one finding.

### 11.4 Fuzz and stress

- Mutation fuzz: 2,000 mutated copies of valid log lines per parser (truncate, delete or retype a random field, swap in `null`, numbers, arrays and deep nesting, random bytes, very long strings). Property: the parser and all detectors never throw and return in bounded time. A fixed seed makes failures reproducible; `FUZZ_SEED` and `FUZZ_N` explore further.
- Random event streams: 500 random sessions through `analyze`, `planFix`, `renderHtml`. Properties: no throw; score in 0..100; counts are non-negative; `fix` twice equals `fix` once.
- Large input: the two limits of section 10.

### 11.5 Redaction

Every string field of a generated log (prompts, commands, paths, outputs, cwd, session id, branch) carries a unique canary token. The redacted HTML and SVG must contain none of them. The same logs with `--reveal` must contain the command and path canaries, which proves the test can see a leak.

### 11.6 Rule safety

Logs whose tool output contains instruction-like text, HTML comments and marker strings. The planned file must contain none of that text, exactly one start and one end marker, and must still parse on the next run.

### 11.6b Brief

The hostile-output logs of 11.6 go through `brief` for each agent: none of the injected text may appear, user quotes must appear, and the brief must contain exactly one task heading and one end marker. A second test checks the four groups and the empty case.

### 11.7 Fix properties

Additions only; idempotence; human edits kept; suppressed keys stay suppressed; `--max` honoured; the diff applies with `git apply` for both an existing and a new file.

### 11.8 End to end

The built CLI (`dist/cli.js`, built by `npm test`) is run on generated logs for `scan`, `fix`, `fix --write`, `fix --check`, `card`, `doctor`, `--json`, plus usage errors and the empty case, with exit codes asserted.

### 11.9 Real logs

Synthetic logs prove the logic, not the formats. Real-format coverage comes from `agentmend doctor`, whose content-free output lets users report unknown record types. Fixtures derived from real sessions are added only after every string in them has been replaced.

## 12. Open questions

- Cursor stores sessions in SQLite. Reading it without a dependency needs `node:sqlite` (Node 22.5+).
- Proposing skills for repeated multi-step workflows needs sequence mining over tool calls; not designed yet.
- Whether a rule should expire when its problem stops appearing.
