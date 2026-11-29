export type AgentKind = "claude" | "codex" | "gemini";

/** One normalized step in a session, agent-independent. */
export type SessionEvent =
  | { kind: "user"; text: string; ts?: string }
  | { kind: "assistant"; text: string; ts?: string }
  | {
      kind: "tool_call";
      id: string;
      tool: string; // normalized: "shell" | "edit" | "write" | "read" | other raw name
      rawTool: string;
      command?: string; // shell commands
      path?: string; // file tools
      ts?: string;
    }
  | {
      kind: "tool_result";
      id: string;
      isError: boolean;
      exitCode?: number;
      /** Head and tail of the output (clipped). */
      output: string;
      /** Full length of the output in characters, before clipping. */
      outputLen: number;
      rejected?: boolean; // the user refused the tool call
      ts?: string;
    }
  | { kind: "interrupt"; ts?: string };

export interface Session {
  agent: AgentKind;
  id: string;
  file: string;
  cwd?: string;
  /** Gemini stores a hash of the project path instead of the path. */
  projectHash?: string;
  startedAt?: string;
  events: SessionEvent[];
}

export type Severity = "high" | "medium" | "low";

/** A rule we propose to add to AGENTS.md / CLAUDE.md. */
export interface Rule {
  /** Stable key used to de-duplicate rules across runs. */
  key: string;
  /** The markdown bullet text (without the leading "- "). */
  text: string;
}

export interface Occurrence {
  sessionId: string;
  agent: AgentKind;
  ts?: string;
}

export interface Finding {
  detector: string;
  title: string; // full detail, local only (may contain paths/commands)
  /** Redacted title that is safe to put in a shareable report card. */
  safeTitle: string;
  severity: Severity;
  count: number;
  sessions: number;
  occurrences: Occurrence[];
  cwd?: string;
  /** Short evidence lines, local only. */
  evidence: string[];
  /** Things the user typed that led to this finding. Never tool output (spec 7.7). */
  quotes?: string[];
  rule?: Rule;
}

export interface DetectorContext {
  sessions: Session[];
}

export interface Detector {
  id: string;
  label: string;
  description: string;
  run(ctx: DetectorContext): Finding[];
}
