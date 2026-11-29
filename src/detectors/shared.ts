import type { Finding, Occurrence, Rule, Session, SessionEvent, Severity } from "../types.js";

export type Call = Extract<SessionEvent, { kind: "tool_call" }>;
export type Result = Extract<SessionEvent, { kind: "tool_result" }>;

export interface Step {
  call: Call;
  result?: Result;
  /** index of the call in session.events */
  index: number;
}

export function steps(s: Session): Step[] {
  const results = new Map<string, Result>();
  for (const e of s.events) if (e.kind === "tool_result") results.set(e.id, e);
  const out: Step[] = [];
  s.events.forEach((e, index) => {
    if (e.kind === "tool_call") out.push({ call: e, result: results.get(e.id), index });
  });
  return out;
}

/** Groups occurrences by (cwd, key) across sessions. */
export class Bucket<T = unknown> {
  readonly items = new Map<string, { cwd?: string; key: string; occ: Occurrence[]; evidence: string[]; data: T[] }>();
  add(s: Session, key: string, evidence?: string, data?: T, ts?: string) {
    const k = `${s.cwd ?? ""}\u0000${key}`;
    let b = this.items.get(k);
    if (!b) this.items.set(k, (b = { cwd: s.cwd, key, occ: [], evidence: [], data: [] }));
    b.occ.push({ sessionId: s.id, agent: s.agent, ts });
    if (evidence && b.evidence.length < 5 && !b.evidence.includes(evidence)) b.evidence.push(evidence);
    if (data !== undefined) b.data.push(data);
  }
  *entries() {
    for (const b of this.items.values()) {
      yield { ...b, count: b.occ.length, sessions: new Set(b.occ.map((o) => o.sessionId)).size };
    }
  }
}

export function severityFor(count: number, sessions: number): Severity {
  if (sessions >= 3 || count >= 8) return "high";
  if (sessions >= 2 || count >= 4) return "medium";
  return "low";
}

export function finding(
  detector: string,
  b: { cwd?: string; occ: Occurrence[]; evidence: string[]; count: number; sessions: number },
  title: string,
  safeTitle: string,
  rule?: Rule,
  severity?: Severity,
): Finding {
  return {
    detector,
    title,
    safeTitle,
    severity: severity ?? severityFor(b.count, b.sessions),
    count: b.count,
    sessions: b.sessions,
    occurrences: b.occ,
    cwd: b.cwd,
    evidence: b.evidence,
    rule,
  };
}

/** First line of output that looks like the actual error. */
export function errorLine(out: string): string | undefined {
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  const hit =
    lines.find((l) => /\b(error|Error|ERROR|ERR!|FAIL|failed|Failed|Traceback|Exception|panic|fatal)\b/.test(l) && !/^Exit code/.test(l)) ??
    lines.find((l) => !/^Exit code/.test(l));
  return hit ? hit.replace(/\x1b\[[0-9;]*m/g, "").slice(0, 160) : undefined;
}

/** What the command is trying to achieve, so a failing and a working variant can be matched. */
export function intentOf(sig: string): string | undefined {
  const toks = sig.split(" ");
  const map: Record<string, string> = {
    pytest: "test", jest: "test", vitest: "test", mocha: "test", rspec: "test", tox: "test",
    tsc: "typecheck", mypy: "typecheck", pyright: "typecheck",
    eslint: "lint", ruff: "lint", biome: "lint", clippy: "lint",
    prettier: "format", black: "format",
  };
  const words: Record<string, string> = {
    test: "test", tests: "test", "test:unit": "test", build: "build", compile: "build", lint: "lint",
    typecheck: "typecheck", "type-check": "typecheck", check: "typecheck", tsc: "typecheck",
    install: "install", i: "install", ci: "install", add: "install", sync: "install",
    dev: "dev", start: "dev", serve: "dev", format: "format", fmt: "format", migrate: "migrate",
  };
  for (let i = toks.length - 1; i >= 0; i--) {
    const hit = words[toks[i]] ?? map[toks[i]];
    if (hit) return hit;
  }
  return undefined;
}

export const INTENT_LABEL: Record<string, string> = {
  test: "run the tests",
  build: "build",
  lint: "lint",
  typecheck: "type-check",
  install: "install dependencies",
  dev: "start the dev server",
  format: "format code",
  migrate: "run migrations",
};
