import { basename } from "node:path";
import type { Analysis } from "./analyze.js";
import { detectors } from "./detectors/index.js";
import { VERSION } from "./version.js";

export interface CardOptions {
  /** Include real commands, paths and project names. Off by default: the card is meant to be shared. */
  reveal?: boolean;
  sinceLabel?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const md = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

const GRADE_COLOR: Record<string, string> = { A: "#3fb950", B: "#7ee787", C: "#d29922", D: "#f0883e", F: "#f85149" };
const AGENT_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" };

function topIssues(a: Analysis, reveal: boolean, n: number) {
  return a.findings
    .filter((f) => f.rule || f.detector === "user-correction")
    .slice(0, n)
    .map((f) => ({
      sev: f.severity,
      text: reveal ? f.title : f.safeTitle,
      repeat: f.sessions >= 2,
      project: reveal && f.cwd ? basename(f.cwd) : undefined,
      fix: reveal ? f.rule?.text : undefined,
    }));
}

/** 1200×630 social card. Contains only aggregate, redacted data unless `reveal`. */
export function renderSvg(a: Analysis, opts: CardOptions = {}): string {
  const color = GRADE_COLOR[a.grade];
  const s = a.stats;
  const agents = Object.entries(s.byAgent)
    .map(([k, v]) => `${AGENT_LABEL[k] ?? k} ${v}`)
    .join("  ·  ");
  const issues = topIssues(a, !!opts.reveal, 4);
  const tiles = [
    [String(s.sessions), "sessions"],
    [String(s.failedCalls), "failed tool calls"],
    [String(s.stopped), "times you hit stop"],
    [String(a.repeats.length), "repeated mistakes"],
  ];
  const tileSvg = tiles
    .map(
      ([v, l], i) =>
        `<g transform="translate(${360 + i * 205},195)"><text class="v">${esc(v)}</text><text class="l" y="34">${esc(l)}</text></g>`,
    )
    .join("");
  const issueSvg = issues
    .map((it, i) => {
      const t = it.text.replace(/`/g, "");
      const txt = t.length > 74 ? t.slice(0, 73) + "…" : t;
      return `<g transform="translate(360,${335 + i * 52})"><circle cx="6" cy="-6" r="6" fill="${it.sev === "high" ? "#f85149" : it.sev === "medium" ? "#d29922" : "#8b949e"}"/><text class="i" x="22">${esc(txt)}</text>${it.repeat ? `<text class="r" x="22" y="22">repeated across sessions</text>` : ""}</g>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<style>
text{font-family:ui-sans-serif,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;fill:#e6edf3}
.h{font-size:30px;font-weight:700}.sub{font-size:18px;fill:#8b949e}
.g{font-size:180px;font-weight:800}.sc{font-size:26px;fill:#8b949e}
.v{font-size:44px;font-weight:700}.l{font-size:16px;fill:#8b949e}
.i{font-size:20px}.r{font-size:14px;fill:#8b949e}.f{font-size:16px;fill:#8b949e}
</style>
<rect width="1200" height="630" rx="24" fill="#0d1117"/>
<rect x="1" y="1" width="1198" height="628" rx="24" fill="none" stroke="#30363d"/>
<text class="h" x="60" y="80">My coding-agent retro</text>
<text class="sub" x="60" y="110">${esc(agents || "no sessions")}${opts.sinceLabel ? `  ·  ${esc(opts.sinceLabel)}` : ""}</text>
<rect x="60" y="150" width="250" height="300" rx="20" fill="#161b22" stroke="${color}" stroke-width="2"/>
<text class="g" x="185" y="370" text-anchor="middle" fill="${color}" style="fill:${color}">${a.grade}</text>
<text class="sc" x="185" y="420" text-anchor="middle">${a.score}/100</text>
${tileSvg}
<text class="sub" x="360" y="290">Top repeated mistakes</text>
${issueSvg || `<text class="i" x="360" y="335">No repeated mistakes found. Nice.</text>`}
<text class="f" x="60" y="590">npx agentmend  ·  runs locally, nothing uploaded</text>
<text class="f" x="1140" y="590" text-anchor="end">github.com/agentcraft-dev/agentmend</text>
</svg>`;
}

export function renderHtml(a: Analysis, opts: CardOptions = {}): string {
  const reveal = !!opts.reveal;
  const svg = renderSvg(a, opts);
  const byDetector = detectors
    .map((d) => {
      const fs = a.findings.filter((f) => f.detector === d.id);
      return { label: d.label, description: d.description, count: fs.reduce((x, f) => x + f.count, 0), issues: fs.length };
    })
    .filter((d) => d.count > 0);
  const max = Math.max(1, ...byDetector.map((d) => d.count));
  const issues = topIssues(a, reveal, 12);

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Coding-agent retro: ${a.grade} (${a.score}/100)</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#010409;color:#e6edf3;font:16px/1.5 ui-sans-serif,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif}
main{max-width:1000px;margin:0 auto;padding:40px 20px 80px}
.card svg{width:100%;height:auto;display:block;border-radius:16px}
h2{font-size:20px;margin:40px 0 12px}
.bar{display:grid;grid-template-columns:200px 1fr 60px;gap:12px;align-items:center;margin:8px 0}
.bar .t{height:12px;border-radius:6px;background:#1f6feb}
.bar small{color:#8b949e}
ul{list-style:none;padding:0}
li{background:#0d1117;border:1px solid #30363d;border-radius:10px;padding:12px 16px;margin:8px 0}
li .sev{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:8px}
li .fix{color:#7ee787;margin-top:6px;font-size:14px}
li .proj{color:#8b949e;font-size:13px;margin-left:8px}
code{background:#161b22;padding:1px 5px;border-radius:4px;font-size:90%}
.note{color:#8b949e;font-size:14px;border-top:1px solid #30363d;margin-top:40px;padding-top:16px}
a{color:#58a6ff}
</style></head><body><main>
<div class="card">${svg}</div>
<h2>Where the friction comes from</h2>
${byDetector
  .map(
    (d) =>
      `<div class="bar" title="${esc(d.description)}"><span>${esc(d.label)}</span><div class="t" style="width:${Math.max(2, (100 * d.count) / max)}%"></div><small>${d.count}</small></div>`,
  )
  .join("\n")}
<h2>Top issues</h2>
<ul>
${issues
  .map(
    (it) =>
      `<li><span class="sev" style="background:${it.sev === "high" ? "#f85149" : it.sev === "medium" ? "#d29922" : "#8b949e"}"></span>${md(it.text)}${it.project ? `<span class="proj">${esc(it.project)}</span>` : ""}${it.fix ? `<div class="fix">fix → ${md(it.fix)}</div>` : ""}</li>`,
  )
  .join("\n")}
</ul>
<p class="note">${
    reveal
      ? "<strong>This card includes commands, paths, project names and fixes.</strong> Check it before sharing."
      : "Privacy: this card holds only counts and generic labels. No prompts, code, commands, file names or project names are included. Generate a detailed private version with <code>--reveal</code>."
  }<br>Generated locally by <a href="https://github.com/agentcraft-dev/agentmend">agentmend</a> v${VERSION}. Run <code>npx agentmend fix</code> in a repo to turn these into AGENTS.md rules.</p>
</main></body></html>`;
}
