export interface ParseStats {
  /** Non-empty lines (or messages) seen. */
  lines: number;
  /** Lines that were not a JSON object. */
  invalid: number;
  /** Lines skipped because another file already held them (resumed sessions). */
  duplicate: number;
  /** Record types this parser does not know, with counts. No content. */
  unknown: Map<string, number>;
}

export interface ParseContext {
  stats: ParseStats;
  /** Record ids seen so far in this run, across files. */
  seen: Set<string>;
}

export const newStats = (): ParseStats => ({ lines: 0, invalid: 0, duplicate: 0, unknown: new Map() });
export const newContext = (): ParseContext => ({ stats: newStats(), seen: new Set() });

export function noteUnknown(stats: ParseStats, type: unknown) {
  // Type names come from the log; keep them short and plain so doctor output stays content-free.
  const k = typeof type === "string" && /^[\w.:\/-]{1,60}$/.test(type) ? type : "(untyped)";
  stats.unknown.set(k, (stats.unknown.get(k) ?? 0) + 1);
}
