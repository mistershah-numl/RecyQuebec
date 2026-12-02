-- ============================================================================
-- Dedicated batch runner (supercomputer / server / Colab) — osint-worker/start.py
-- ----------------------------------------------------------------------------
-- scripts/batch-runner.ts processes the job_rows queue outside the web app.
-- Each running runner upserts one row here every ~20 s. While a runner is
-- online the web app stops processing rows itself (pumpJob / cron hook), so
-- the database receives one batched stream of writes instead of many.
--
-- Additive only: nothing existing is changed. If this migration is not applied
-- the app keeps working exactly as before (in-app processing).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.worker_runners (
  id              text PRIMARY KEY,                 -- hostname:pid:start
  user_id         uuid NULL,                        -- NULL = serves every user's batches
  hostname        text,
  label           text,
  status          text NOT NULL DEFAULT 'online',   -- online | draining | offline
  max_concurrency integer NOT NULL DEFAULT 0,       -- machine ceiling set when the runner started
  active_rows     integer NOT NULL DEFAULT 0,
  rows_done       integer NOT NULL DEFAULT 0,
  rows_failed     integer NOT NULL DEFAULT 0,
  jobs            jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{ job_id, name, parallel, active, ... }]
  backends        jsonb NOT NULL DEFAULT '[]'::jsonb,   -- Python worker processes and their load
  meta            jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at      timestamptz NOT NULL DEFAULT now(),
  last_seen       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS worker_runners_seen_idx ON public.worker_runners (status, last_seen DESC);

ALTER TABLE public.worker_runners ENABLE ROW LEVEL SECURITY;

-- Signed-in users can see the runners that serve them (read-only).
-- The runner writes with the service-role key, which bypasses RLS.
DROP POLICY IF EXISTS "worker_runners_select_own" ON public.worker_runners;
CREATE POLICY "worker_runners_select_own" ON public.worker_runners
  FOR SELECT TO authenticated
  USING (user_id IS NULL OR user_id = auth.uid());

-- ----------------------------------------------------------------------------
-- Database size for the runner's "do not fill the database" guard.
-- The runner (service-role key) calls this every ~10 min; when the database
-- reaches 95 % of RUNNER_DB_LIMIT_MB (Free plan: 500 MB) it stops taking new
-- rows — records are still backed up on the runner machine — and continues
-- by itself once space is freed. Not callable by signed-in users.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.recyc_db_usage()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT jsonb_build_object(
    'database_bytes', pg_database_size(current_database()),
    'job_logs_bytes', pg_total_relation_size('public.job_logs'),
    'contacts_bytes', pg_total_relation_size('public.contacts'),
    'job_rows_bytes', pg_total_relation_size('public.job_rows')
  );
$$;

REVOKE ALL ON FUNCTION public.recyc_db_usage() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recyc_db_usage() FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recyc_db_usage() TO service_role;
