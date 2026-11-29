import { basename } from "node:path";
import type { Detector, Finding, Session } from "../types.js";
import { SAFE_PATH_RE, plural, relPath, safePath } from "../util.js";
import { Bucket, finding, steps } from "./shared.js";

const GENERATED_RE =
  /(^|\/)(dist|build|out|\.next|coverage|vendor|node_modules|__generated__|generated)\/|\.(min\.js|lock|snap)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|go\.sum)$|\.generated\.|_pb2\.py$|\.pb\.go$/;

function editFailureReason(out: string): string {
  if (/has not been read yet|Read it first/i.test(out)) return "not read first";
  if (/modified since (?:it was )?read|has been modified|File has been unexpectedly modified/i.test(out)) return "changed under it";
  if (/String to replace not found|old_string|Failed to find expected lines|verification failed|Failed to find context/i.test(out)) return "stale snippet";
  if (/Found \d+ matches|not unique|multiple matches/i.test(out)) return "ambiguous snippet";
  return "other";
}

/** Files whose edits keep failing, or that get rewritten over and over. */
export const editHotspot: Detector = {
  id: "edit-hotspot",
  label: "Edit hotspots",
  description: "Files where edits keep failing or get redone many times in one session.",
  run({ sessions }) {
    const fails = new Bucket<string>();
    const churn = new Bucket<number>();
    for (const s of sessions) {
      const perFile = new Map<string, number>();
      for (const x of steps(s)) {
        if ((x.call.tool !== "edit" && x.call.tool !== "write") || !x.call.path) continue;
        const p = relPath(x.call.path, s.cwd);
        if (x.result?.isError && !x.result.rejected) {
          fails.add(s, p, undefined, editFailureReason(x.result.output), x.call.ts);
        } else if (x.result && !x.result.isError) {
          perFile.set(p, (perFile.get(p) ?? 0) + 1);
        }
      }
      for (const [p, n] of perFile) if (n >= 12) churn.add(s, p, undefined, n);
    }
    const out: Finding[] = [];
    for (const b of fails.entries()) {
      if (b.count < 3 && b.sessions < 2) continue;
      const reasons = new Map<string, number>();
      for (const r of b.data) reasons.set(r, (reasons.get(r) ?? 0) + 1);
      const top = [...reasons.entries()].sort((a, c) => c[1] - a[1])[0]?.[0];
      let text: string;
      if (GENERATED_RE.test(b.key)) {
        text = `Do not edit \`${b.key}\` by hand; it is generated. Change its source and regenerate it.`;
      } else if (top === "changed under it") {
        text = `\`${b.key}\` is often rewritten by tooling (formatter, codegen, watcher) while you work. Re-read it right before each edit.`;
      } else if (top === "ambiguous snippet") {
        text = `\`${b.key}\` has many near-identical blocks. When editing it, include enough surrounding lines to make the match unique.`;
      } else {
        text = `Edits to \`${b.key}\` often miss (${plural(b.count, "failed edit")}). Re-read the exact lines you are changing right before editing, and make small edits.`;
      }
      out.push(
        finding(
          "edit-hotspot",
          b,
          `Edits to \`${b.key}\` failed ${b.count}× (${top})`,
          `Edits to ${safePath(b.key)} failed ${b.count}×`,
          { key: `edit:${b.key}`, text },
        ),
      );
    }
    for (const b of churn.entries()) {
      if (b.sessions < 2) continue;
      const max = Math.max(...b.data);
      out.push(
        finding(
          "edit-hotspot",
          b,
          `\`${b.key}\` was rewritten up to ${max}× in one session (${plural(b.sessions, "session")})`,
          `One ${safePath(b.key).replace(/^an? /, "")} was rewritten up to ${max}× in one session`,
          {
            key: `churn:${b.key}`,
            text: `\`${b.key}\` tends to be edited over and over in one task. Plan the full change to it before the first edit.`,
          },
          "low",
        ),
      );
    }
    return out;
  },
};

const MISSING_RES = [
  /ENOENT: no such file or directory, (?:open|stat|scandir|lstat) '([^']+)'/,
  /(?:cannot access|can't open|cannot open|cat:|ls:|cd:|sed:|head:|tail:)\s*'?([^':\n]+?)'?: No such file or directory/,
  /can't open file '([^']+)'/,
  /^(?:File does not exist|<tool_use_error>File does not exist)/,
];

/** Paths the agent keeps looking for that are not there. */
export const missingPath: Detector = {
  id: "missing-path",
  label: "Phantom paths",
  description: "Files or folders the agent expected but that do not exist.",
  run({ sessions }) {
    const bucket = new Bucket<string | undefined>();
    for (const s of sessions) {
      const st = steps(s);
      st.forEach((x, i) => {
        if (!x.result?.isError || x.result.rejected) return;
        const out = x.result.output.slice(0, 2000);
        let path: string | undefined;
        for (const re of MISSING_RES) {
          const m = re.exec(out);
          if (!m) continue;
          // A path printed by a tool only counts when the agent asked for that path (spec 7.5).
          path = m[1] === undefined ? x.call.path : (x.call.command ?? x.call.path ?? "").includes(m[1].trim()) ? m[1] : undefined;
          break;
        }
        if (!path) return;
        path = relPath(path.trim(), s.cwd);
        // The path may come from tool output, which is untrusted: plain path characters only (spec 7.5).
        if (path.startsWith("/tmp/") || !SAFE_PATH_RE.test(path)) return;
        // Did the agent find the file under another path later in the session?
        const name = basename(path);
        let real: string | undefined;
        for (let j = i + 1; j < st.length; j++) {
          const y = st[j];
          if (y.call.path && basename(y.call.path) === name && !y.result?.isError) {
            const rp = relPath(y.call.path, s.cwd);
            if (rp !== path) real = rp;
            break;
          }
        }
        bucket.add(s, path, undefined, real, x.call.ts);
      });
    }
    const out: Finding[] = [];
    for (const b of bucket.entries()) {
      if (b.sessions < 2 && b.count < 3) continue;
      const real = b.data.find(Boolean);
      out.push(
        finding(
          "missing-path",
          b,
          `Looked for missing \`${b.key}\` ${b.count}×${real ? ` (it lives at \`${real}\`)` : ""}`,
          `Looked for a path that doesn't exist, ${b.count}×`,
          {
            key: `path:${b.key}`,
            text: real ? `\`${b.key}\` does not exist; the file is at \`${real}\`.` : `\`${b.key}\` does not exist in this repo. Do not look for it.`,
          },
        ),
      );
    }
    return out;
  },
};

const ALWAYS_READ_RE = /(^|\/)(AGENTS\.md|CLAUDE\.md|GEMINI\.md|README\.md|package\.json|pyproject\.toml|Cargo\.toml|go\.mod|tsconfig\.json)$/i;

/** Files the agent opens at the start of most sessions: it re-learns the layout each time (spec D10). */
export const rediscovery: Detector = {
  id: "rediscovery",
  label: "Rediscovery",
  description: "Files the agent re-reads at the start of most sessions.",
  run({ sessions }) {
    const byProject = new Map<string, { eligible: Session[]; files: Map<string, Session[]> }>();
    for (const s of sessions) {
      if (!s.cwd) continue;
      const st = steps(s);
      if (st.length < 5) continue;
      let p = byProject.get(s.cwd);
      if (!p) byProject.set(s.cwd, (p = { eligible: [], files: new Map() }));
      p.eligible.push(s);
      const first = new Set<string>();
      let reads = 0;
      for (const x of st) {
        if (x.call.tool !== "read" || !x.call.path || !x.result || x.result.isError) continue;
        if (++reads > 12) break;
        const rp = relPath(x.call.path, s.cwd);
        if (rp.startsWith("/") || ALWAYS_READ_RE.test(rp)) continue; // outside the repo, or read anyway
        first.add(rp);
      }
      for (const f of first) (p.files.get(f) ?? p.files.set(f, []).get(f)!).push(s);
    }
    const out: Finding[] = [];
    for (const [cwd, p] of byProject) {
      const start = [...p.files.entries()]
        .filter(([, ss]) => ss.length >= 3 && ss.length * 2 >= p.eligible.length)
        .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
        .slice(0, 6);
      if (start.length < 2) continue;
      const occ = new Map<string, Session>();
      for (const [, ss] of start) for (const s of ss) occ.set(s.id, s);
      const b = {
        cwd,
        occ: [...occ.values()].map((s) => ({ sessionId: s.id, agent: s.agent, ts: s.startedAt })),
        evidence: [],
        count: occ.size,
        sessions: occ.size,
      };
      out.push(
        finding(
          "rediscovery",
          b,
          `The agent re-reads the same ${start.length} files at the start of ${plural(occ.size, "session")}`,
          `Re-read the same ${start.length} files at the start of ${plural(occ.size, "session")}`,
          { key: "start-files", text: `Key files, read these first: ${start.map(([f]) => `\`${f}\``).join(", ")}.` },
          p.eligible.length < 5 ? "low" : "medium",
        ),
      );
    }
    return out;
  },
};
