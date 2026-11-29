import type { AgentKind, Finding, Session } from "./types.js";
import { ALL_AGENTS, projectMatcher } from "./discover.js";
import { detectors } from "./detectors/index.js";
import { steps } from "./detectors/shared.js";
import { sanitizeRule } from "./util.js";

export interface Stats {
  sessions: number;
  byAgent: Partial<Record<AgentKind, number>>;
  projects: number;
  userMessages: number;
  toolCalls: number;
  failedCalls: number;
  stopped: number;
  firstAt?: string;
  lastAt?: string;
}

export interface Analysis {
  stats: Stats;
  findings: Finding[];
  score: number;
  grade: string;
  /** Findings that happened in 2+ separate sessions: lessons the agent didn't keep. */
  repeats: Finding[];
}

const SEV = { high: 0, medium: 1, low: 2 } as const;

export function computeStats(sessions: Session[]): Stats {
  const st: Stats = { sessions: sessions.length, byAgent: {}, projects: 0, userMessages: 0, toolCalls: 0, failedCalls: 0, stopped: 0 };
  const projects = new Set<string>();
  for (const s of sessions) {
    st.byAgent[s.agent] = (st.byAgent[s.agent] ?? 0) + 1;
    if (s.cwd) projects.add(s.cwd);
    if (s.startedAt) {
      if (!st.firstAt || s.startedAt < st.firstAt) st.firstAt = s.startedAt;
      if (!st.lastAt || s.startedAt > st.lastAt) st.lastAt = s.startedAt;
    }
    for (const e of s.events) {
      if (e.kind === "user") st.userMessages++;
      if (e.kind === "interrupt") st.stopped++;
    }
    for (const x of steps(s)) {
      st.toolCalls++;
      if (x.result?.rejected) st.stopped++;
      else if (x.result?.isError) st.failedCalls++;
    }
  }
  st.projects = projects.size;
  // fixed agent order, whatever order the sessions came in
  st.byAgent = Object.fromEntries(ALL_AGENTS.filter((a) => st.byAgent[a]).map((a) => [a, st.byAgent[a]]));
  return st;
}

export function scoreOf(stats: Stats, findings: Finding[]): number {
  if (!stats.toolCalls) return 100;
  const corrections = findings.filter((f) => f.detector === "user-correction" && !f.rule).reduce((a, f) => a + f.count, 0);
  const per100 = (100 * (stats.failedCalls + 2 * stats.stopped + 3 * corrections)) / stats.toolCalls;
  const repeats = findings.filter((f) => f.sessions >= 2 && f.rule).length;
  const s = 100 * Math.exp(-per100 / 60) - Math.min(15, repeats * 1.5);
  return Math.max(0, Math.min(100, Math.round(s)));
}

export function gradeOf(score: number): string {
  return score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
}

export function analyze(sessions: Session[]): Analysis {
  const all = detectors.flatMap((d) => d.run({ sessions }));
  for (const f of all) if (f.rule) f.rule = { key: sanitizeRule(f.rule.key, 200).replace(/[^\w .:\/@+~-]/g, "_"), text: sanitizeRule(f.rule.text) };
  all.sort((a, b) => SEV[a.severity] - SEV[b.severity] || b.sessions - a.sessions || b.count - a.count);
  // Two detectors can reach the same fix (e.g. a rejected and a corrected `git push`); keep the stronger one.
  const seen = new Set<string>();
  const findings = all.filter((f) => {
    if (!f.rule) return true;
    const k = `${f.cwd ?? ""}\u0000${f.rule.key}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const stats = computeStats(sessions);
  const score = scoreOf(stats, findings);
  return { stats, findings, score, grade: gradeOf(score), repeats: findings.filter((f) => f.sessions >= 2) };
}

/** Findings that belong to one repository. */
export function forProject(findings: Finding[], dir: string): Finding[] {
  const match = projectMatcher(dir);
  return findings.filter((f) => match(f.cwd));
}
