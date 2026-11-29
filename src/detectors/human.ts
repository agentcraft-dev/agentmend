import type { Detector, Finding, Session } from "../types.js";
import { commandSignature, plural, relPath, safePath, safeSignature, truncate } from "../util.js";
import { Bucket, finding, type Call } from "./shared.js";

const CORRECTION_RE =
  /^(?:no\b|nope\b|stop\b|wait\b|wrong\b|don'?t\b|do not\b|never\b|undo\b|revert\b|that'?s (?:not|wrong)|that is (?:not|wrong)|not what i|why did you|why are you|you (?:broke|deleted|removed|ignored|forgot|didn'?t)|i (?:said|told you|asked you)|actually,? (?:no|don'?t|that)|please don'?t|hold on)/i;

function actionKey(c: Call, cwd?: string): { key: string; label: string; safe: string } | undefined {
  if (c.tool === "shell" && c.command) {
    const sig = commandSignature(c.command);
    if (!sig) return undefined;
    return { key: `shell:${sig}`, label: `\`${sig}\``, safe: safeSignature(sig) };
  }
  if ((c.tool === "edit" || c.tool === "write") && c.path) {
    const p = relPath(c.path, cwd);
    return { key: `edit:${p}`, label: `editing \`${p}\``, safe: `editing ${safePath(p)}` };
  }
  return undefined;
}

function askRule(key: string, label: string, why: string) {
  if (key.startsWith("shell:")) {
    const sig = key.slice(6);
    return { key: `ask:${key}`, text: `Ask before running \`${sig}\` (${why}).` };
  }
  return { key: `ask:${key}`, text: `Do not change \`${key.slice(5)}\` unless the task asks for it (${why}).` };
}

function lastCallBefore(s: Session, i: number): Call | undefined {
  for (let j = i - 1; j >= 0; j--) {
    const e = s.events[j];
    if (e.kind === "user") return undefined;
    if (e.kind === "tool_call") return e;
  }
  return undefined;
}

/** The user refused a tool call, or hit Esc while it ran. */
export const rejectedAction: Detector = {
  id: "rejected-action",
  label: "Rejected actions",
  description: "Tool calls the user refused or interrupted.",
  run({ sessions }) {
    const bucket = new Bucket<{ label: string; safe: string }>();
    for (const s of sessions) {
      const calls = new Map<string, Call>();
      s.events.forEach((e, i) => {
        if (e.kind === "tool_call") calls.set(e.id, e);
        let c: Call | undefined;
        if (e.kind === "tool_result" && e.rejected) c = calls.get(e.id);
        else if (e.kind === "interrupt") {
          const prev = s.events[i - 1];
          if (prev?.kind === "tool_call") c = prev;
          else if (prev?.kind === "tool_result" && !prev.rejected) c = calls.get(prev.id);
        }
        if (!c) return;
        const a = actionKey(c, s.cwd);
        if (a) bucket.add(s, a.key, undefined, { label: a.label, safe: a.safe }, e.ts);
      });
    }
    const out: Finding[] = [];
    for (const b of bucket.entries()) {
      if (b.count < 2) continue;
      const { label, safe } = b.data[0];
      out.push(
        finding(
          "rejected-action",
          b,
          `You stopped ${label} ${b.count}×`,
          `You stopped ${safe} ${b.count}×`,
          askRule(b.key, label, `the user stopped it ${plural(b.count, "time")} before`),
        ),
      );
    }
    return out;
  },
};

/** The user pushed back right after the agent did something. */
export const userCorrection: Detector = {
  id: "user-correction",
  label: "Corrections",
  description: "Messages where you told the agent it got something wrong.",
  run({ sessions }) {
    const total = new Bucket<string>();
    const byAction = new Bucket<{ label: string; safe: string }>();
    for (const s of sessions) {
      let agentActed = false;
      s.events.forEach((e, i) => {
        if (e.kind === "tool_call" || e.kind === "assistant") agentActed = true;
        if (e.kind !== "user") return;
        const isCorrection = agentActed && CORRECTION_RE.test(e.text.trim());
        agentActed = false;
        if (!isCorrection) return;
        const c = lastCallBefore(s, i);
        const a = c && actionKey(c, s.cwd);
        total.add(s, "corrections", (a ? `after ${a.label}: ` : "") + `“${truncate(e.text, 160)}”`, e.text, e.ts);
        if (a) byAction.add(s, a.key, `“${truncate(e.text, 160)}”`, { label: a.label, safe: a.safe }, e.ts);
      });
    }
    const out: Finding[] = [];
    for (const b of total.entries()) {
      if (b.count < 2) continue;
      out.push(
        finding(
          "user-correction",
          b,
          `You corrected the agent ${b.count}× in ${plural(b.sessions, "session")}`,
          `Corrected the agent ${b.count}× in ${plural(b.sessions, "session")}`,
          undefined,
          b.count >= 10 ? "high" : b.count >= 4 ? "medium" : "low",
        ),
      );
      out[out.length - 1].quotes = b.evidence;
    }
    for (const b of byAction.entries()) {
      if (b.sessions < 2) continue;
      const { label, safe } = b.data[0];
      out.push(
        finding(
          "user-correction",
          b,
          `You pushed back right after ${label}, ${b.count}× in ${plural(b.sessions, "session")}`,
          `Pushed back right after ${safe}, ${b.count}×`,
          askRule(b.key, label, `the user pushed back on it in ${plural(b.sessions, "session")}`),
        ),
      );
      out[out.length - 1].quotes = b.evidence;
    }
    return out;
  },
};

const CUE_RE =
  /\b(always|never|don'?t|do not|make sure|remember|must|should(?:n'?t)?|avoid|prefer|instead of|stop|no need to|only use|use \S+ (?:instead|not|for))\b/i;
const STOP = new Set(
  "the a an and or but to of in on for with this that it is are be you your we our i me my please also just can could would will then so if when from at as by not no do dont don't make sure use using should always never remember".split(
    " ",
  ),
);

export function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9_./@:-]+/g, " ")
      .split(" ")
      .map((w) => w.replace(/^[.:/-]+|[.:/-]+$/g, ""))
      .filter((w) => w.length >= 3 && !STOP.has(w)),
  );
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter || 1);
}

function cleanDirective(s: string): string {
  let t = s
    .trim()
    .replace(/^(?:and|also|pls|please|ok(?:ay)?|so|but|btw|again|remember(?: to)?|make sure(?: to| you)?)[,:]?\s+/i, "")
    .replace(/\s+/g, " ")
    .replace(/[,;:]+$/, "");
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (!/[.!]$/.test(t)) t += ".";
  return t.replace(/!+$/, ".");
}

export function directives(text: string): string[] {
  if (text.length > 4000) return []; // pasted logs / specs, not instructions
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 15 && x.length <= 220 && !x.endsWith("?") && CUE_RE.test(x))
    // Reactions to one specific action ("stop, don't push") are handled by the correction detectors.
    .filter((x) => !CORRECTION_RE.test(x) || /^(?:don'?t|do not|never)\b/i.test(x));
}

const MAX_DIRECTIVES = 5000;

/** The same instruction typed into several sessions: the clearest sign it belongs in AGENTS.md. */
export const repeatedInstruction: Detector = {
  id: "repeated-instruction",
  label: "Repeated instructions",
  description: "Instructions you have typed into several separate sessions.",
  run({ sessions }) {
    type C = { cwd?: string; toks: Set<string>; members: { s: Session; text: string; ts?: string }[] };
    const clusters: C[] = [];
    // Clustering is quadratic; keep the newest sentences per project (spec 10).
    const perProject = new Map<string, { s: Session; d: string; ts?: string }[]>();
    for (const s of sessions) {
      for (const e of s.events) {
        if (e.kind !== "user") continue;
        for (const d of directives(e.text)) {
          const k = s.cwd ?? "";
          (perProject.get(k) ?? perProject.set(k, []).get(k)!).push({ s, d, ts: e.ts });
        }
      }
    }
    for (const list of perProject.values()) {
      for (const { s, d, ts } of list.slice(-MAX_DIRECTIVES)) {
        {
          const e = { ts };
          const t = tokens(d);
          if (t.size < 2) continue;
          let best: C | undefined;
          let bestScore = 0;
          for (const c of clusters) {
            if (c.cwd !== s.cwd) continue;
            const j = jaccard(t, c.toks);
            if (j > bestScore) [best, bestScore] = [c, j];
          }
          if (best && bestScore >= 0.5) best.members.push({ s, text: d, ts: e.ts });
          else clusters.push({ cwd: s.cwd, toks: t, members: [{ s, text: d, ts: e.ts }] });
        }
      }
    }
    const out: Finding[] = [];
    for (const c of clusters) {
      const bucket = new Bucket();
      for (const m of c.members) bucket.add(m.s, "x", `“${truncate(m.text, 160)}”`, undefined, m.ts);
      const [b] = [...bucket.entries()];
      if (b.sessions < 2) continue;
      // Prefer the most recent phrasing, which tends to be the most precise.
      const text = cleanDirective(c.members[c.members.length - 1].text);
      out.push(
        finding(
          "repeated-instruction",
          b,
          `You told the agent “${truncate(text, 80)}” in ${plural(b.sessions, "session")}`,
          `Repeated the same instruction in ${plural(b.sessions, "session")}`,
          { key: `say:${[...c.toks].sort().join(" ")}`, text },
          b.sessions >= 3 ? "high" : "medium",
        ),
      );
      out[out.length - 1].quotes = b.evidence;
    }
    return out;
  },
};
