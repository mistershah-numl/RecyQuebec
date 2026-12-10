// Shared (client + server) limits for "parallel rows": how many companies of
// one batch are processed at the same time.

/** Highest per-batch value the front end offers (a dedicated runner can use all of it). */
export const MAX_PARALLEL_ROWS = 50;

/** The web app itself (Vercel functions) never runs more than this many at once. */
export const MAX_IN_APP_PARALLEL_ROWS = 25;

/** Choices offered in the "rows processed at the same time" dropdowns. */
export const PARALLEL_CHOICES = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50] as const;

/** A runner counts as online while its heartbeat is younger than this. */
export const RUNNER_ONLINE_WINDOW_MS = 75_000;

function normUrl(u: unknown): string {
  return typeof u === "string"
    ? u
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/+$/, "")
    : "";
}

/**
 * Whether a runner takes this user's batches.
 * - A runner started for one user (RUNNER_USER_ID / RUNNER_USER_EMAIL) serves only that user.
 * - A runner started without a user serves everyone who has NOT saved their own worker
 *   URL in Settings, plus anyone whose saved URL is this runner's own ngrok address.
 *   Someone who runs start.py with their own ngrok key and pastes that URL in Settings
 *   therefore keeps using their own worker. A runner without an ngrok address serves
 *   everyone, as before.
 */
export function runnerServesUser(
  runner: { user_id?: string | null; meta?: { public_url?: string | null } | null },
  userId: string,
  userWorkerUrl: string | null | undefined,
): boolean {
  if (runner.user_id) return runner.user_id === userId;
  const mine = normUrl(userWorkerUrl);
  const its = normUrl(runner.meta?.public_url);
  // no ngrok address (supercomputer / server runner): nothing to compare, serves everyone as before
  if (!mine || !its) return true;
  return mine === its;
}
