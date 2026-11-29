# Changelog

## 0.3.0

- `agentmend brief`: a task for the coding agent you already run. It verifies each finding against the repository, drops noise, sharpens the rules, and writes rules for corrections the fixed detectors could not interpret. No model API and no key.
- Findings carry what the user said at the time.

## 0.2.0

- Gemini CLI parser (experimental).
- New detectors: timeouts, and files re-read at the start of most sessions.
- `agentmend doctor` and `fix --check`.
- Tool output can no longer reach a rule; rules and keys are sanitized.
- `fix` keeps the managed block byte for byte, handles CRLF files and damaged markers, and skips lessons the file already states.
- The printed diff applies with `git apply`.
- Streaming parsers with bounded memory; resumed Claude Code sessions are not counted twice.
- Projects reached through a symlink are matched (this affected macOS).
- A specification in `docs/SPEC.md`, and tests for detector thresholds, fuzzing, large inputs, redaction and the CLI.

## 0.1.0

- First version: Claude Code and Codex parsers, eight detectors, `fix`, and a redacted report card.
