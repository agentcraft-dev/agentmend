# Contributing

Thanks for helping. agentmend is small on purpose: no runtime dependencies, no network, plain heuristics. Changes that keep it that way are the easiest to merge.

## Setup

```bash
git clone https://github.com/agentcraft-dev/agentmend && cd agentmend
npm install
npm test          # builds, then runs every test (about 10 seconds)
```

Try it without your own logs:

```bash
node scripts/make-demo-logs.mjs /tmp/demo /tmp/demo/repo
node dist/cli.js --since all --claude-dir /tmp/demo/.claude/projects --codex-dir /tmp/demo/.codex/sessions --gemini-dir /tmp/none
```

## How the code is laid out

| Path | What it does |
| --- | --- |
| `src/parsers/` | One file per agent. Turns a log file into normalized events. |
| `src/detectors/` | Pure functions from sessions to findings. |
| `src/fix.ts` | Plans and applies the managed block, and prints the diff. |
| `src/brief.ts` | The brief for the user's own agent. |
| `src/card.ts` | The redacted report card. |
| `docs/SPEC.md` | The exact behaviour. Code and tests must match it. |

## The rules that matter

1. **The spec is the source of truth.** If you change behaviour, change `docs/SPEC.md` in the same pull request.
2. **Tool output is untrusted.** Nothing a command printed may be copied into a rule, the brief, or the redacted card. See spec 7.5. `test/privacy.test.ts` enforces it; extend it when you add a detector.
3. **Parsers never throw on file content.** Check the type of every field you read. `test/fuzz.test.ts` will find it if you don't.
4. **A rule has to earn its place.** Every rule costs context in every future session. New detectors need a threshold, and a test one step below it that does not fire.
5. **No real session data in the repo.** Fixtures are synthetic. If you derive one from a real log, replace every string.
6. **No runtime dependencies.**

## Adding a parser

Copy `src/parsers/codex.ts`, map the format to `SessionEvent`s, register it in `src/discover.ts`, and add fixtures to `test/parsers.test.ts` and a builder to `test/helpers.ts` so the detector tests run against it too. Call `noteUnknown` for record types you do not handle, so `agentmend doctor` can report them.

## Adding a detector

Add it under `src/detectors/`, register it in `src/detectors/index.ts`, describe the exact signal, threshold, rule text and key in the spec, and give it a `safeTitle` that contains no private text.

## Reporting a format change

Agent log formats change without notice. If sessions are missing, run `npx agentmend doctor` and open an issue with its output. It contains no log content.
