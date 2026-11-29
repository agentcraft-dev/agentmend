<h1 align="center">agentmend</h1>

<p align="center"><b>Your coding agent makes the same mistakes every week.<br>agentmend finds them in your local session logs and writes the fix into <code>AGENTS.md</code>.</b></p>

<p align="center">
  <a href="https://github.com/agentcraft-dev/agentmend/actions/workflows/ci.yml"><img src="https://github.com/agentcraft-dev/agentmend/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="0 dependencies">
  <img src="https://img.shields.io/badge/network%20calls-0-brightgreen" alt="0 network calls">
  <img src="https://img.shields.io/badge/node-%E2%89%A520-339933" alt="Node 20+">
</p>

<p align="center"><img src="docs/demo.svg" alt="agentmend fix proposing AGENTS.md rules, each with the evidence behind it" width="820"></p>

Works with **Claude Code** and **Codex**, plus **Gemini CLI** (experimental). No config, no API key, no dependencies, and **nothing leaves your machine**.

## Quick start

You need Node 20 or newer. There is nothing to configure:

```bash
npx github:agentcraft-dev/agentmend
```

That reads the last 30 days of your agent sessions and lists what keeps going wrong, per project. Then, inside a repository:

```bash
npx github:agentcraft-dev/agentmend fix           # preview the rules it would add to AGENTS.md / CLAUDE.md
npx github:agentcraft-dev/agentmend fix --write   # add them
```

Or install it once and use the short name, as the rest of this page does:

```bash
npm install -g github:agentcraft-dev/agentmend
agentmend fix
```

| Command | What it does |
| --- | --- |
| `agentmend` | Recurring problems across all your projects |
| `agentmend fix` | A diff of new rules for the repo you are in. Dry run unless `--write` |
| `agentmend brief` | Hands the findings to your own agent to verify and sharpen |
| `agentmend card` | A shareable report card, redacted by default |
| `agentmend doctor` | What it found and parsed, with no log content |

## Why

Agents don't remember. Every new session you type "use pnpm, not npm" again, watch it retry `npm test` three times, and hit Esc on the same `git push`. The evidence is already on your disk: Claude Code and Codex log every session as JSONL. Nobody reads them.

Other tools turn those logs into charts. agentmend turns them into a **diff**:

```diff
$ agentmend fix

  + Use pnpm, not npm.
    because: You told the agent “Use pnpm, not npm.” in 4 sessions
  + Ask before running git push (the user pushed back on it in 3 sessions).
    because: You pushed back right after git push, 3× in 3 sessions
  + To run the tests, run pnpm test. Plain npm test kept failing (6 failures in 2 sessions).
    because: npm test failed 6× across 2 sessions
  + src/config.ts does not exist; the file is at src/lib/config.ts.
    because: Looked for missing src/config.ts 3× (it lives at src/lib/config.ts)

--- a/AGENTS.md
+++ b/AGENTS.md
@@ -2,3 +2,12 @@
 Monorepo for the shop.
 
+<!-- agentmend:start -->
+## Lessons from past agent sessions
+
+- Use pnpm, not npm. <!-- am:say:npm pnpm workspace -->
+- Ask before running `git push` (the user pushed back on it in 3 sessions). <!-- am:ask:shell:git push -->
+- To run the tests, run `pnpm test`. Plain `npm test` kept failing (6 failures in 2 sessions). <!-- am:retry:npm test -->
+- `src/config.ts` does not exist; the file is at `src/lib/config.ts`. <!-- am:path:src/config.ts -->
+<!-- agentmend:end -->

  Dry run. Apply with agentmend fix --write
```

Because it reads **every** agent's logs, a lesson Codex learned the hard way also gets fixed for Claude Code, and the other way round.

## How it compares

| | agentmend | Usage dashboards and "wrapped" reports | Asking the agent to "write a CLAUDE.md" |
| --- | --- | --- | --- |
| Reads what actually went wrong in past sessions | yes | yes | no, it reads the code |
| Output | a diff to your instruction file | charts and stats | a generic project summary |
| Evidence for each rule | counts and what you said | n/a | none |
| Covers several agents in one pass | yes | usually one | one |
| Needs a model or API key | no | varies | yes |
| Safe to re-run | yes, additions only, your edits win | n/a | rewrites the file |

If you want charts of tokens and time, use a dashboard. agentmend only cares about one question: what should the instruction file say so that this does not happen again?

## What it detects

| Detector | What it looks for | The fix it writes |
| --- | --- | --- |
| Repeated instructions | The same instruction typed into 2+ separate sessions | The instruction itself, as a rule |
| Corrections | "no", "stop", "I said…" right after the agent acts | "Ask before…" for actions you push back on repeatedly |
| Rejected actions | Tool calls you refused or interrupted | "Ask before running `X`" |
| Retry loops | The same command failing 3+ times in a session | The variant that finally worked |
| Missing tools & scripts | `command not found`, `Missing script` | What exists instead |
| Edit hotspots | Files where edits keep failing or get redone | Per-file guidance (generated file, reformatted under you, …) |
| Phantom paths | Files the agent keeps looking for that aren't there | Where the file really is |
| Context floods | Commands that dump 20k+ characters into context | How to run them quietly |
| Timeouts | Commands that keep hitting the tool timeout | Run in the background, or with a longer timeout |
| Rediscovery | Files the agent re-reads at the start of most sessions | "Key files, read these first: …" |

The exact rules and thresholds are in [docs/SPEC.md](docs/SPEC.md). All detectors are plain heuristics over the logs. No LLM is called, so a run is free, takes a second or two, and gives the same answer every time.

## `agentmend fix`

- Run it from a repo root. It only uses sessions that ran in that directory.
- It is a dry run by default and prints a diff. `--write` applies it.
- It writes to `AGENTS.md`, or to `CLAUDE.md` if that is the only one you have (`--target` to choose).
- Rules live in one marked block. Everything outside the block is never touched.
- Re-runs are idempotent. If you reword a rule inside the block, your edit wins. To reject a rule for good, delete its text and keep its `<!-- am:… -->` comment.
- A lesson the file already states in your own words is not added again.
- `--check` exits 1 when new rules are waiting, for CI or a session-end hook.
- The diff it prints applies cleanly with `git apply`.
- One-off, low-signal findings are left out, and the block is capped (`--max`, default 15). A rule has to earn its place in the context window.

## `agentmend brief`

The detectors are fixed rules. They count well, but they cannot judge: they can't tell a one-off from a habit, can't check a claim against your code, and can't turn "no, I said the other file" into a rule.

Your agent can. So instead of calling a model, agentmend writes a brief for the agent you already run:

```
> run "agentmend brief" and follow it
```

The brief lists each finding with its draft rule and **what you actually said** at the time, and asks the agent to check every item against the repository, drop the noise, rewrite the rules so they are specific, and write rules for the corrections that the fixed rules could not interpret. The agent edits the same managed block, so later `agentmend fix` runs keep its work. It also flags rules that are already in your file but are not working.

No API key, no new dependency, and agentmend itself still sends nothing anywhere. The brief contains your own prompts for that one repo and never any command output, so it cannot carry injected instructions.

## `agentmend card`

<p align="center"><img src="docs/card.svg" alt="example report card" width="640"></p>

Writes `agentmend-card.html` and a 1200×630 `agentmend-card.svg`.

The card is **redacted by default**: counts, a grade and generic labels like "Edits to a .ts file failed 4×". No prompts, code, commands, file names or project names. A test in this repo enforces that. Use `--reveal` for a detailed private version.

## `agentmend doctor`

Shows which log folders were found, how many files and sessions were parsed, and which record types the parsers did not recognise. It prints counts and type names only, never log content, so you can paste it into an issue when something looks off. Log formats change; this is how we find out.

## Options

```
--since <30d|2w|48h|date|all>            How far back to look (default: 30d)
--agent <claude|codex|gemini>            Only read one agent's logs
--project <dir>                          Limit to sessions run in this directory
--json                                   Machine-readable output
--claude-dir, --codex-dir, --gemini-dir  Override log locations
```

Logs are read from `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR`), `~/.codex/sessions` (or `$CODEX_HOME`) and `~/.gemini/tmp`.

Gemini CLI support is experimental: the parser was written from the format's documentation and has seen few real logs. Run `agentmend doctor` and open an issue if the numbers look wrong.

## Privacy and safety

- **No network, no dependencies.** agentmend reads your logs, prints to your terminal, and writes only the files you ask for.
- **The report card is redacted.** A test plants a marker in every field of a log and fails if any of them shows up in the card.
- **Tool output never reaches your instruction file.** `AGENTS.md` is trusted input for your agent, and command output is not: a dependency's install script can print anything. Rules are built from your own messages and from commands and paths the agent chose. Text printed by tools is never copied in, and everything is sanitized. A test feeds hostile output through every detector to prove it.
- **It will not break your file.** Additions only, your text is kept byte for byte, and damaged markers stop the run instead of being guessed at.

## How it is tested

More than 90 tests, run on Linux and macOS for Node 20, 22 and 24:

- every detector at its threshold, firing and not firing, for each agent;
- 6,000 mutated log files per run through the parsers and everything downstream, plus random event streams, with fixed seeds;
- a 200 MB session file and a 1,000-session scan, with time and memory limits;
- the redaction and injection tests above;
- the built CLI end to end, including exit codes.

`FUZZ_SEED=7 FUZZ_N=20000 npm test` explores further.

## Try it without your own logs

```bash
git clone https://github.com/agentcraft-dev/agentmend && cd agentmend
npm install && npm run build
node scripts/make-demo-logs.mjs /tmp/demo /tmp/demo/repo
node dist/cli.js --since all --claude-dir /tmp/demo/.claude/projects --codex-dir /tmp/demo/.codex/sessions --gemini-dir /tmp/none
```

## FAQ

**Does it send my code or prompts anywhere?** No. There is no network code in the package, and no dependency that could add some.

**Will it mess up my `AGENTS.md`?** It only ever adds bullets inside one marked block, shows you the diff first, and never changes a line you wrote.

**I use `CLAUDE.md`, not `AGENTS.md`.** It writes to whichever exists. If you keep both, put the single line `@AGENTS.md` in `CLAUDE.md` so Claude Code reads the shared file.

**The rules feel generic or noisy.** Run `agentmend brief` through your agent. It checks every finding against the repo and rewrites or drops it. If a rule is plain wrong, please open a "Noisy or wrong rule" issue: thresholds are tuned from those.

**It found no sessions.** Run `agentmend doctor`. It shows where it looked and what it could parse, and its output is safe to paste into an issue.

**Does it work on Windows?** It should, but it is only tested on Linux and macOS so far.

## Roadmap

- Cursor and opencode parsers, and Gemini CLI out of experimental
- Propose skills and slash commands for multi-step workflows you repeat
- `agentmend fix --pr` to open the pull request for you
- A hook that runs the retro when a session ends

Parsers are one small file each (`src/parsers`), and so are detectors (`src/detectors`). Pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

MIT
