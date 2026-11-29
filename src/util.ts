import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";

/** Lines longer than this are skipped unparsed (a single 50 MB line is never a normal record). */
const MAX_LINE = 20 * 1024 * 1024;

/** Streams a JSONL file one record at a time; broken or half-written lines are skipped. */
export async function* streamJsonl(file: string, stats?: { lines: number; invalid: number }): AsyncGenerator<any> {
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (stats) stats.lines++;
    let o: unknown;
    if (line.length <= MAX_LINE) {
      try {
        o = JSON.parse(line);
      } catch {
        /* broken or half-written line */
      }
    }
    if (o && typeof o === "object" && !Array.isArray(o)) yield o;
    else if (stats) stats.invalid++;
  }
}

export async function readJsonl(file: string): Promise<any[]> {
  const out: any[] = [];
  for await (const o of streamJsonl(file)) out.push(o);
  return out;
}

/** Keep the head and tail of big tool output; detectors only need the edges plus the true length. */
export function clip(s: string, head = 6000, tail = 3000): string {
  return s.length <= head + tail ? s : s.slice(0, head) + "\n…\n" + s.slice(-tail);
}

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const obj = (v: unknown): Record<string, any> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : undefined;
export const MAX_USER_TEXT = 20_000;
export const MAX_ASSISTANT_TEXT = 2_000;

/** Make text safe to place in a markdown bullet inside the managed block (spec 7.5). */
export function sanitizeRule(s: string, max = 300): string {
  let t = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  // Removing a marker can join its neighbours into a new one, so repeat until none is left.
  for (let prev = ""; prev !== t; ) {
    prev = t;
    t = t.replace(/<!--|-->/g, "");
  }
  t = t.replace(/\s+/g, " ").trim();
  if (t.length > max) t = t.slice(0, max - 1).trimEnd() + "…";
  // an odd number of backticks would leave an open code span
  if ((t.match(/`/g)?.length ?? 0) % 2) t = t.replace(/`/g, "").replace(/\s+/g, " ");
  return t;
}

/** Quote a value as inline code; backticks inside it would end the span early. */
export const code = (s: string, max = 80): string => "`" + truncate(s.replace(/`/g, ""), max) + "`";

export const SAFE_PATH_RE = /^[A-Za-z0-9_@.~/+-]{1,160}$/;
export const SAFE_NAME_RE = /^[\w.@/:-]{1,64}$/;

export async function walkFiles(dir: string, sinceMs = 0, ext = ".jsonl", maxDepth = 6): Promise<string[]> {
  const out: string[] = [];
  async function go(d: string, depth: number) {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory() && depth < maxDepth) await go(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(ext)) {
        if (sinceMs) {
          try {
            if ((await stat(p)).mtimeMs < sinceMs) continue;
          } catch {
            continue;
          }
        }
        out.push(p);
      }
    }
  }
  await go(dir, 0);
  return out.sort();
}

export function parseSince(s: string | undefined): number {
  if (!s || s === "all") return 0;
  const m = /^(\d+)\s*([dwh])$/.exec(s.trim());
  if (m) {
    const n = Number(m[1]);
    const unit = m[2] === "h" ? 3600e3 : m[2] === "w" ? 7 * 86400e3 : 86400e3;
    return Date.now() - n * unit;
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`Cannot parse --since "${s}" (try 30d, 2w, 48h, all, or a date)`);
  return t;
}

const WRAPPERS = new Set(["npx", "bunx", "pnpx", "uvx", "sudo", "time", "env", "nohup", "exec"]);
const RUNNERS: Record<string, string[]> = {
  pnpm: ["exec", "dlx", "run"],
  yarn: ["run", "dlx", "exec"],
  npm: ["run", "exec"],
  bun: ["run", "x"],
  uv: ["run"],
  poetry: ["run"],
  pipenv: ["run"],
  bundle: ["exec"],
};

/** Strip noise so retries of "the same" command group together. */
export function cleanCommand(cmd: string): string {
  let c = cmd.trim();
  // Take the last segment of `cd foo && X` chains, which is what actually ran.
  c = c.replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/, "");
  c = c.replace(/^(?:source\s+\S+\s*(?:&&|;)\s*)+/, "");
  c = c.replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, ""); // FOO=1 BAR=2 cmd
  c = c.replace(/\s*\|\s*(?:tail|head|grep|less|cat|tee)\b.*$/s, "");
  c = c.replace(/\s*2>&1\s*/g, " ");
  c = c.replace(/\s+/g, " ").trim();
  return c;
}

/** Programs whose second word is a subcommand or task, not an argument. */
const SUBCOMMAND_PROGRAMS = new Set(
  (
    "git gh npm pnpm yarn bun deno cargo go make just task docker docker-compose podman kubectl helm terraform aws gcloud az " +
    "uv pip pip3 pipx poetry pipenv conda bundle gem rails rake mix composer dotnet mvn gradle gradlew brew apt apt-get systemctl " +
    "vitest ruff turbo nx next nuxt vite astro expo prisma drizzle-kit supabase wrangler vercel netlify firebase playwright cypress " +
    "alembic django-admin flask rustup swift xcodebuild flutter dart bazel buck nix"
  ).split(" "),
);

/** "npm run test -- --watch" -> "npm run test"; "npx vitest run x.ts" -> "vitest run". */
export function commandSignature(cmd: string): string {
  const toks = cleanCommand(cmd).split(" ").filter(Boolean);
  while (toks.length && WRAPPERS.has(toks[0])) toks.shift();
  if (toks.length && toks[0] === "python" && toks[1] === "-m") toks.splice(0, 2);
  if (toks.length && /^python3?$/.test(toks[0]) && toks[1] === "-m") toks.splice(0, 2);
  if (!toks.length) return "";
  const prog = toks[0].replace(/^.*\//, (m) => (toks[0].startsWith("./") ? "./" : ""));
  const sig = [prog];
  const next = toks[1];
  if (next && SUBCOMMAND_PROGRAMS.has(prog.replace(/^\.\//, "")) && /^[a-z][\w:-]*$/i.test(next)) {
    sig.push(next);
    const runner = RUNNERS[prog];
    if (runner?.includes(next) && toks[2] && !toks[2].startsWith("-")) sig.push(toks[2]);
  }
  return sig.join(" ").slice(0, 60);
}

const KNOWN_PROGRAMS = new Set(
  (
    "npm pnpm yarn bun node deno npx tsc tsx jest vitest mocha eslint prettier biome turbo nx vite next " +
    "python python3 pip pip3 uv poetry pytest ruff mypy black tox pipenv " +
    "go cargo rustc rustup make cmake gcc clang java javac mvn gradle gradlew dotnet swift xcodebuild " +
    "ruby bundle rails rake rspec php composer mix elixir " +
    "git gh docker docker-compose kubectl helm terraform aws gcloud az " +
    "ls cat grep rg find sed awk curl wget jq cd mkdir rm cp mv chmod touch echo head tail sort xargs which " +
    "psql mysql sqlite3 redis-cli playwright cypress storybook prisma drizzle-kit alembic supabase vercel wrangler"
  ).split(" "),
);
const KNOWN_SUBS = new Set(
  (
    "test tests build install i ci add remove run dev start lint format typecheck check exec dlx " +
    "status diff commit push pull checkout switch rebase merge log stash fetch clone reset restore branch apply " +
    "up down compose ps logs migrate generate deploy init sync fmt vet clippy tidy get mod"
  ).split(" "),
);

/** Signature that is safe for a public report card: only well-known programs and subcommands survive. */
export function safeSignature(sig: string): string {
  const [p, s] = sig.split(" ");
  if (!p || !KNOWN_PROGRAMS.has(p)) return "a project script";
  return s && KNOWN_SUBS.has(s) ? `${p} ${s}` : p;
}

export function safePath(p: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(p);
  return m ? `a .${m[1]} file` : "a file";
}

export function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

export function relPath(p: string, cwd?: string): string {
  if (cwd && p.startsWith(cwd + "/")) return p.slice(cwd.length + 1);
  return p;
}

export function plural(n: number, w: string, ws = w + "s"): string {
  return `${n} ${n === 1 ? w : ws}`;
}
