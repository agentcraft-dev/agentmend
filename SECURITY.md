# Security

agentmend reads private session logs and writes to files that coding agents treat as trusted instructions. Two properties are security boundaries:

1. **Nothing a tool printed may reach an instruction file or the brief.** A way to get attacker-controlled text (for example from a dependency's install output, a test log, or a file name) into `AGENTS.md`, `CLAUDE.md` or the output of `agentmend brief` is a vulnerability.
2. **The default report card is redacted.** Any prompt, code, command, path, file name or project name appearing in a card generated without `--reveal` is a vulnerability.

agentmend makes no network requests. A code path that opens a connection is also a vulnerability.

## Reporting

Please report privately through GitHub: the repository's **Security** tab, then **Report a vulnerability**. Do not include real session logs; a synthetic log that reproduces the problem is ideal (`scripts/make-demo-logs.mjs` shows the formats).

Only the latest release is supported.
