-- ============================================================================
-- Batch performance + full per-record history
-- ----------------------------------------------------------------------------
-- Purely additive: no data is changed or removed. The application works with
-- or without this migration (it falls back to slower queries), but applying it
-- removes most of the database lag on large batches.
-- ============================================================================

-- 1. Per-record log lookup -------------------------------------------------
-- Every record log line starts with "[<row number>] Company · ...". This
-- generated column extracts that number once, at insert time, so the batch
-- page can load the full history of ONE record (or export a whole batch)
-- through an index instead of scanning every log line of the job.
ALTER TABLE public.job_logs
  ADD COLUMN IF NOT EXISTS row_no integer
  GENERATED ALWAYS AS (NULLIF(substring(message FROM '^\[(\d{1,9})\]'), '')::integer) STORED;

CREATE INDEX IF NOT EXISTS job_logs_job_row_idx
  ON public.job_logs (job_id, row_no, id);

-- 2. Duplicate guards run on every saved record ----------------------------
-- The worker checks "is this email / phone / domain already used by another
-- company?" for every record. Without these indexes each check scans all of
-- the user's contacts, which is what slows the database down as it grows.
CREATE INDEX IF NOT EXISTS contacts_user_email_idx
  ON public.contacts (user_id, email) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS contacts_user_phone_idx
  ON public.contacts (user_id, phone) WHERE phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS contacts_user_domain_idx
  ON public.contacts (user_id, domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS contacts_user_neq_idx
  ON public.contacts (user_id, neq) WHERE neq IS NOT NULL;
CREATE INDEX IF NOT EXISTS contacts_user_company_idx
  ON public.contacts (user_id, company_name);

-- Batch page + counters: contacts of one job, by company / by status.
CREATE INDEX IF NOT EXISTS contacts_job_company_idx
  ON public.contacts (job_id, company_name);
CREATE INDEX IF NOT EXISTS contacts_job_status_idx
  ON public.contacts (job_id, verification_status);

-- 3. Record list on the batch page (newest activity first) -----------------
CREATE INDEX IF NOT EXISTS job_rows_job_claimed_idx
  ON public.job_rows (job_id, claimed_at DESC NULLS LAST, row_index);

-- 4. Stop streaming every log line through Realtime ------------------------
-- The web app polls; nothing subscribes to job_logs over Realtime. With
-- REPLICA IDENTITY FULL each of the thousands of log inserts per batch was
-- decoded and broadcast for nothing.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'job_logs'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.job_logs;
  END IF;
END $$;
ALTER TABLE public.job_logs REPLICA IDENTITY DEFAULT;

ANALYZE public.job_logs;
ANALYZE public.contacts;
ANALYZE public.job_rows;
