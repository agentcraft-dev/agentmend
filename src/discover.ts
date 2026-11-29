import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { AgentKind, Session } from "./types.js";
import { walkFiles } from "./util.js";
import { parseClaudeFile } from "./parsers/claude.js";
import { parseCodexFile } from "./parsers/codex.js";
import { parseGeminiFile } from "./parsers/gemini.js";
import { newStats, type ParseContext, type ParseStats } from "./parsers/common.js";

export const ALL_AGENTS: AgentKind[] = ["claude", "codex", "gemini"];

export interface LoadOptions {
  sinceMs?: number;
  agents?: AgentKind[];
  claudeDir?: string;
  codexDir?: string;
  geminiDir?: string;
  /** Only keep sessions whose cwd is this directory or inside it. */
  project?: string;
}

export function defaultDirs(): Record<AgentKind, string> {
  const home = homedir();
  return {
    claude: join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"),
    codex: join(process.env.CODEX_HOME || join(home, ".codex"), "sessions"),
    gemini: join(home, ".gemini", "tmp"),
  };
}

export interface Scanned {
  agent: AgentKind;
  dir: string;
  found: boolean;
  files: number;
  sessions: number;
  failedFiles: number;
  stats: ParseStats;
}

export interface LoadResult {
  sessions: Session[];
  scanned: Scanned[];
}

const PARSERS: Record<AgentKind, { ext: string; parse: (f: string, ctx: ParseContext) => Promise<Session | null> }> = {
  claude: { ext: ".jsonl", parse: parseClaudeFile },
  codex: { ext: ".jsonl", parse: parseCodexFile },
  gemini: { ext: ".json", parse: parseGeminiFile },
};

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * Predicate: is this cwd the project directory or inside it? Both sides are also
 * compared with symlinks resolved, because a shell and an agent can disagree on
 * the spelling of one directory (on macOS, /var is a link to /private/var).
 */
export function projectMatcher(dir: string): (cwd: string | undefined) => boolean {
  const roots = [...new Set([resolve(dir), real(resolve(dir))])];
  const cache = new Map<string, boolean>();
  const under = (c: string) => roots.some((r) => c === r || c.startsWith(r.endsWith(sep) ? r : r + sep) || c.startsWith(r + "/"));
  return (cwd) => {
    if (!cwd) return false;
    let hit = cache.get(cwd);
    if (hit === undefined) cache.set(cwd, (hit = under(cwd) || under(real(cwd))));
    return hit;
  };
}

export async function loadSessions(opts: LoadOptions = {}): Promise<LoadResult> {
  const dirs = defaultDirs();
  const override: Partial<Record<AgentKind, string | undefined>> = { claude: opts.claudeDir, codex: opts.codexDir, gemini: opts.geminiDir };
  const agents = opts.agents ?? ALL_AGENTS;
  const sinceMs = opts.sinceMs ?? 0;
  const sessions: Session[] = [];
  const scanned: Scanned[] = [];
  const seen = new Set<string>();

  for (const agent of ALL_AGENTS) {
    if (!agents.includes(agent)) continue;
    const dir = override[agent] ?? dirs[agent];
    const found = existsSync(dir);
    let files = found ? await walkFiles(dir, sinceMs, PARSERS[agent].ext) : [];
    if (agent === "gemini") files = files.filter((f) => /[\\/]chats[\\/][^\\/]+$/.test(f));
    const sc: Scanned = { agent, dir, found, files: files.length, sessions: 0, failedFiles: 0, stats: newStats() };
    scanned.push(sc);
    const ctx: ParseContext = { stats: sc.stats, seen };
    // Claude Code files are read one at a time, in sorted order, so that lines copied
    // into a resumed session are always attributed to the same file (deterministic output).
    const queue = [...files];
    await Promise.all(
      Array.from({ length: agent === "claude" ? 1 : 8 }, async () => {
        for (let f = queue.shift(); f; f = queue.shift()) {
          try {
            const s = await PARSERS[agent].parse(f, ctx);
            if (s) {
              sessions.push(s);
              sc.sessions++;
            }
          } catch {
            sc.failedFiles++;
          }
        }
      }),
    );
  }

  // Gemini logs hold sha256(project path), not the path: recover it from paths we know.
  if (sessions.some((s) => s.projectHash && !s.cwd)) {
    const known = new Map<string, string>();
    const candidates = new Set<string>([process.cwd()]);
    if (opts.project) candidates.add(resolve(opts.project)).add(real(resolve(opts.project)));
    candidates.add(real(process.cwd()));
    for (const s of sessions) if (s.cwd) candidates.add(s.cwd);
    for (const c of candidates) known.set(createHash("sha256").update(c).digest("hex"), c);
    for (const s of sessions) if (!s.cwd && s.projectHash) s.cwd = known.get(s.projectHash);
  }

  let out = sessions;
  if (sinceMs) out = out.filter((s) => !s.startedAt || !(Date.parse(s.startedAt) < sinceMs));
  if (opts.project) {
    const match = projectMatcher(opts.project);
    out = out.filter((s) => match(s.cwd));
  }
  const when = (s: Session) => (s.startedAt && Date.parse(s.startedAt)) || 0;
  out.sort((a, b) => when(a) - when(b) || a.id.localeCompare(b.id) || a.file.localeCompare(b.file));
  return { sessions: out, scanned };
}
