// Postgres refuses NUL characters in text and jsonb ("unsupported Unicode escape
// sequence"), and a lone surrogate half breaks JSON. Pages sometimes contain both.

// eslint-disable-next-line no-control-regex -- matching NUL is the point
const BAD_CHARS = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function cleanDbText(s: string): string {
  return s.replace(BAD_CHARS, "");
}

/** Copy of a value with every string (and object key) cleaned for the database. */
export function cleanForDb<T>(value: T, depth = 0): T {
  if (typeof value === "string") return cleanDbText(value) as T;
  if (value === null || typeof value !== "object" || depth > 40) return value;
  if (Array.isArray(value)) return value.map((v) => cleanForDb(v, depth + 1)) as T;
  if (value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>))
    out[cleanDbText(k)] = cleanForDb(v, depth + 1);
  return out as T;
}

/**
 * Batches with at least this many rows store compact details in the database
 * (the dedicated runner still keeps every full line in its local backups/ folder).
 * Smaller batches keep everything, as before.
 */
export const COMPACT_STORAGE_ROWS = 1000;

export function isLargeBatch(job: { total_rows?: number | null } | null | undefined): boolean {
  return Number(job?.total_rows ?? 0) >= COMPACT_STORAGE_ROWS;
}

/** Longest log line stored for a large batch. */
const COMPACT_LINE_CHARS = 600;

/**
 * The database copy of a log line for a large batch: raw-HTML source lines are
 * left out (they are ~75 % of all log text; the record keeps its source list) and
 * long lines are shortened. null = do not store this line.
 */
export function compactLogLine(message: string): string | null {
  if (/\[RAW (?:SOURCE|EXECUTION)\]/.test(message)) return null;
  return message.length > COMPACT_LINE_CHARS ? `${message.slice(0, COMPACT_LINE_CHARS - 1)}…` : message;
}
