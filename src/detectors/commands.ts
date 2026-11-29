import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Detector, Finding } from "../types.js";
import { SAFE_NAME_RE, cleanCommand, commandSignature, plural, safeSignature, truncate } from "../util.js";
import { Bucket, INTENT_LABEL, errorLine, finding, intentOf, steps } from "./shared.js";

const isShellFail = (st: ReturnType<typeof steps>[number]) =>
  st.call.tool === "shell" && st.result && st.result.isError && !st.result.rejected;
const isShellOk = (st: ReturnType<typeof steps>[number]) =>
  st.call.tool === "shell" && st.result && !st.result.isError;

/** Same command failing again and again in one session. */
export const retryLoop: Detector = {
  id: "retry-loop",
  label: "Retry loops",
  description: "The same command failed 3+ times in one session.",
  run({ sessions }) {
    const bucket = new Bucket<{ worked?: string; failed: string }>();
    for (const s of sessions) {
      const st = steps(s);
      const fails = new Map<string, number[]>();
      st.forEach((x, i) => {
        if (!isShellFail(x) || !x.call.command) return;
        const sig = commandSignature(x.call.command);
        if (!sig) return;
        (fails.get(sig) ?? fails.set(sig, []).get(sig)!).push(i);
      });
      for (const [sig, idx] of fails) {
        if (idx.length < 3) continue;
        const failedCmd = cleanCommand(st[idx[0]].call.command!);
        // Did a different variant with the same intent succeed later?
        const intent = intentOf(sig);
        let worked: string | undefined;
        for (let j = idx[idx.length - 1] + 1; j < st.length && intent; j++) {
          const x = st[j];
          if (!isShellOk(x) || !x.call.command) continue;
          const wsig = commandSignature(x.call.command);
          if (intentOf(wsig) === intent && wsig !== sig) {
            worked = cleanCommand(x.call.command);
            break;
          }
        }
        const err = errorLine(st[idx[idx.length - 1]].result!.output);
        for (let k = 0; k < idx.length; k++) {
          bucket.add(s, sig, k === 0 && err ? `${sig}: ${err}` : undefined, k === 0 ? { worked, failed: failedCmd } : undefined, st[idx[k]].call.ts);
        }
      }
    }
    const out: Finding[] = [];
    for (const b of bucket.entries()) {
      const worked = b.data.map((d) => d.worked).find(Boolean);
      const intent = intentOf(b.key);
      let text: string;
      if (worked && intent) {
        text = `To ${INTENT_LABEL[intent] ?? intent}, run \`${truncate(worked, 80)}\`. Plain \`${b.key}\` kept failing (${plural(b.count, "failure")} in ${plural(b.sessions, "session")}).`;
      } else {
        // The error text itself is never copied into a rule: tool output is untrusted (spec 7.5).
        text = `\`${b.key}\` often fails in this repo (${plural(b.count, "failure")} in ${plural(b.sessions, "session")}). Read the whole error and fix the cause before running it again; do not re-run it unchanged.`;
      }
      out.push(
        finding(
          "retry-loop",
          b,
          `\`${b.key}\` failed ${b.count}× across ${plural(b.sessions, "session")}`,
          `${safeSignature(b.key)} was retried after failing, ${b.count}× in ${plural(b.sessions, "session")}`,
          { key: `retry:${b.key}`, text },
        ),
      );
    }
    return out;
  },
};

type Kind = "program" | "script" | "module";

const NOT_FOUND_RES: [RegExp, (m: RegExpExecArray) => { kind: Kind; name: string }][] = [
  [/command not found: ([\w.@/-]+)/, (m) => ({ kind: "program", name: m[1] })],
  [/(?:^|\n|: )([\w.@/-]+): command not found(?!:)/, (m) => ({ kind: "program", name: m[1] })],
  [/'([\w.@/-]+)' is not recognized as an internal or external command/, (m) => ({ kind: "program", name: m[1] })],
  [/spawn ([\w.@/-]+) ENOENT/, (m) => ({ kind: "program", name: m[1] })],
  [/Missing script: "?([\w:.-]+)"?/, (m) => ({ kind: "script", name: m[1] })],
  [/ERR_PNPM_NO_SCRIPT[^"]*"?([\w:.-]+)"?/, (m) => ({ kind: "script", name: m[1] })],
  [/error Command "([\w:.-]+)" not found/, (m) => ({ kind: "script", name: m[1] })],
  [/No module named '?([\w.]+)'?\s*$/m, (m) => ({ kind: "module", name: m[1] })],
];

function scriptsOf(cwd?: string): string[] {
  if (!cwd) return [];
  const p = join(cwd, "package.json");
  if (!existsSync(p)) return [];
  try {
    return Object.keys(JSON.parse(readFileSync(p, "utf8")).scripts ?? {});
  } catch {
    return [];
  }
}

/** The agent reached for a tool or script that is not there. */
export const missingCommand: Detector = {
  id: "missing-command",
  label: "Missing tools & scripts",
  description: "Commands or package scripts that do not exist in this environment.",
  run({ sessions }) {
    const bucket = new Bucket<{ kind: Kind; worked?: string }>();
    for (const s of sessions) {
      const st = steps(s);
      st.forEach((x, i) => {
        if (!isShellFail(x)) return;
        const out = x.result!.output.slice(0, 4000);
        for (const [re, f] of NOT_FOUND_RES) {
          const m = re.exec(out);
          if (!m) continue;
          const hit = f(m);
          if (!SAFE_NAME_RE.test(hit.name)) break;
          // Output is untrusted: a program or script name only counts when the agent itself typed it (spec 7.5).
          if (hit.kind !== "module" && !new RegExp(`(^|[\\s/;&|("'])${hit.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[\\s;&|)"'])`).test(x.call.command ?? "")) break;
          let worked: string | undefined;
          const intent = x.call.command ? intentOf(commandSignature(x.call.command)) : undefined;
          for (let j = i + 1; j < Math.min(st.length, i + 8) && intent; j++) {
            const y = st[j];
            if (isShellOk(y) && y.call.command && intentOf(commandSignature(y.call.command)) === intent) {
              worked = cleanCommand(y.call.command);
              break;
            }
          }
          bucket.add(s, `${hit.kind}:${hit.name}`, x.call.command ? truncate(x.call.command, 100) : undefined, { kind: hit.kind, worked }, x.call.ts);
          break;
        }
      });
    }
    const out: Finding[] = [];
    for (const b of bucket.entries()) {
      const [kind, ...rest] = b.key.split(":");
      const name = rest.join(":");
      const worked = b.data.map((d) => d.worked).find(Boolean);
      let text: string;
      if (kind === "script") {
        const scripts = scriptsOf(b.cwd);
        text = `There is no \`${name}\` package script.${scripts.length ? ` Available scripts: ${scripts.slice(0, 12).map((x) => `\`${x}\``).join(", ")}.` : ""}${worked ? ` Use \`${truncate(worked, 70)}\`.` : ""}`;
      } else if (kind === "module") {
        text = `The Python module \`${name}\` is not installed in the environment you used.${worked ? ` Use \`${truncate(worked, 70)}\`.` : " Check which environment the project uses before running Python."}`;
      } else {
        text = `\`${name}\` is not installed here.${worked ? ` Use \`${truncate(worked, 70)}\` instead.` : " Do not try to use it."}`;
      }
      out.push(
        finding(
          "missing-command",
          b,
          kind === "script" ? `Missing script \`${name}\` was called ${b.count}×` : `\`${name}\` not found, ${b.count}×`,
          kind === "script" ? `A package script that doesn't exist was called ${b.count}×` : kind === "module" ? `A Python module was missing ${b.count}×` : `${safeSignature(name) === "a project script" ? "A tool that isn't installed" : safeSignature(name)} was used but not installed, ${b.count}×`,
          { key: `missing:${b.key}`, text },
        ),
      );
    }
    return out;
  },
};

/** Commands whose output floods the context window. */
export const outputFlood: Detector = {
  id: "output-flood",
  label: "Context floods",
  description: "Commands that dumped 20k+ characters into the context.",
  run({ sessions }) {
    const LIMIT = 20_000;
    const bucket = new Bucket<number>();
    for (const s of sessions) {
      for (const x of steps(s)) {
        if (x.call.tool !== "shell" || !x.call.command || !x.result) continue;
        const n = x.result.outputLen;
        if (n < LIMIT && !/output (?:was )?truncated|\[\.\.\. *\d+ (?:lines|characters) truncated/i.test(x.result.output)) continue;
        const sig = commandSignature(x.call.command);
        if (sig) bucket.add(s, sig, undefined, n, x.call.ts);
      }
    }
    const out: Finding[] = [];
    for (const b of bucket.entries()) {
      if (b.count < 2) continue;
      const avg = Math.round(b.data.reduce((a, c) => a + c, 0) / b.data.length / 1000);
      const intent = intentOf(b.key);
      const tip =
        intent === "test"
          ? "run only the relevant test file, or add `| tail -n 80`"
          : intent === "build" || intent === "install"
            ? "add `| tail -n 40` and only read more if it failed"
            : "narrow it, or pipe through `| head -n 100`";
      out.push(
        finding(
          "output-flood",
          b,
          `\`${b.key}\` dumped ~${avg}k chars into context, ${b.count}×`,
          `${safeSignature(b.key)} flooded the context window ${b.count}×`,
          { key: `flood:${b.key}`, text: `\`${b.key}\` prints a lot of output (~${avg}k chars). To keep context small, ${tip}.` },
          b.count >= 6 ? "medium" : "low",
        ),
      );
    }
    return out;
  },
};

const TIMEOUT_RE = /Command timed out after|timed out after \d+|command timed out/i;

/** Commands that hit the tool timeout (spec D9). */
export const timeout: Detector = {
  id: "timeout",
  label: "Timeouts",
  description: "Commands that ran into the tool timeout.",
  run({ sessions }) {
    const bucket = new Bucket();
    for (const s of sessions) {
      for (const x of steps(s)) {
        if (x.call.tool !== "shell" || !x.call.command || !x.result || x.result.rejected) continue;
        if (x.result.exitCode !== 124 && !TIMEOUT_RE.test(x.result.output.slice(0, 2000)) && !TIMEOUT_RE.test(x.result.output.slice(-500))) continue;
        const sig = commandSignature(x.call.command);
        if (sig) bucket.add(s, sig, undefined, undefined, x.call.ts);
      }
    }
    const out: Finding[] = [];
    for (const b of bucket.entries()) {
      if (b.count < 2) continue;
      const text =
        intentOf(b.key) === "dev"
          ? `\`${b.key}\` does not exit. Run it in the background and do not wait for it.`
          : `\`${b.key}\` is slow and has timed out ${plural(b.count, "time")}. Run it with a longer timeout, or narrow it.`;
      out.push(
        finding(
          "timeout",
          b,
          `\`${b.key}\` timed out ${b.count}× in ${plural(b.sessions, "session")}`,
          `${safeSignature(b.key)} timed out ${b.count}×`,
          { key: `timeout:${b.key}`, text },
        ),
      );
    }
    return out;
  },
};
