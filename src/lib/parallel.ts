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
