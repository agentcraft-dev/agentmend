// Render ANSI terminal output (stdin) as a static SVG "screenshot" for the README.
// Usage: FORCE_COLOR=1 node dist/cli.js ... | node scripts/ansi-to-svg.mjs "$ command" 40 > docs/demo.svg
import { readFileSync } from "node:fs";

const [title = "", maxLines = "60"] = process.argv.slice(2);
const input = readFileSync(0, "utf8");
const COLORS = { 31: "#ff6b6b", 32: "#5fd07a", 33: "#f5c94e", 34: "#6cb6ff", 35: "#d58bff", 36: "#56d4dd", 90: "#7d8590" };
const FG = "#e6edf3";
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const lines = input.split("\n").slice(0, Number(maxLines));
if (title) lines.unshift("\u0000" + title, "");
const lh = 19, cw = 8.4, padX = 20, padTop = 48;
const width = Math.ceil(Math.max(...lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").length)) * cw + padX * 2);
const height = lines.length * lh + padTop + 16;

let body = "";
lines.forEach((line, i) => {
  const y = padTop + i * lh;
  if (line.startsWith("\u0000")) {
    body += `<text x="${padX}" y="${y}" fill="#7d8590">${esc(line.slice(1))}</text>\n`;
    return;
  }
  let fg = FG, bold = false, dim = false, spans = "", rects = "", col = 0;
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    const m = part.match(/^\x1b\[([0-9;]*)m$/);
    if (m) {
      for (const code of m[1].split(";").map(Number)) {
        if (code === 0) { fg = FG; bold = false; dim = false; }
        else if (code === 1) bold = true;
        else if (code === 2) dim = true;
        else if (COLORS[code]) fg = COLORS[code];
      }
      continue;
    }
    if (!part) continue;
    // Draw bar characters as rectangles so they render identically everywhere.
    if (/^[█░]+$/.test(part)) {
      const full = part[0] === "█";
      rects += `<rect x="${(padX + col * cw).toFixed(1)}" y="${y - 12}" width="${(part.length * cw).toFixed(1)}" height="14" rx="2" fill="${full ? fg : "#30363d"}"/>`;
      col += part.length;
      continue;
    }
    spans += `<tspan x="${(padX + col * cw).toFixed(1)}" fill="${dim ? "#7d8590" : fg}"${bold ? ' font-weight="700"' : ""}>${esc(part)}</tspan>`;
    col += [...part].length;
  }
  body += rects + `<text y="${y}" xml:space="preserve">${spans}</text>\n`;
});

process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="14">
<rect width="100%" height="100%" rx="10" fill="#0d1117"/>
<circle cx="20" cy="18" r="6" fill="#ff5f57"/><circle cx="40" cy="18" r="6" fill="#febc2e"/><circle cx="60" cy="18" r="6" fill="#28c840"/>
${body}</svg>
`);
