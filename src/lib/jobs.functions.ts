// ============================================================================
// RECYC OSINT - BATCH QUEUE & JOB MANAGEMENT SERVER FUNCTIONS
// ============================================================================
// Server functions (TanStack Start `createServerFn`):
// - `pumpJob`: Client-side reactive pump that drives row enrichment while dashboard is open.
// - `probeWorker`: Connection tester for external Google Colab / VPS OSINT workers.
// - `claim_job_rows`: Interacts with PostgreSQL queue RPC to lease rows with heartbeat tracking.
// - `exportContactsPage` / `exportJobLogsPage`: paginated CSV / TXT exports assembled in the browser.
// ============================================================================
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { collectiveScore, scoreLabel } from "./domain-authority";
import { createServerFn } from "@tanstack/react-start";
import { MAX_ROW_TIMEOUT_SECONDS, MIN_ROW_TIMEOUT_SECONDS, parseDurationToSeconds } from "@/lib/duration";
import { employeeBandFromSourceRow } from "@/lib/req";
import { isRoleMailbox, type ExportedContact } from "@/lib/export-format";
import { MAX_PARALLEL_ROWS, RUNNER_ONLINE_WINDOW_MS, runnerServesUser } from "@/lib/parallel";
import { MAX_AI_PROMPTS, MAX_AI_PROMPT_CHARS, readSavedPrompts, type SavedAiPrompt } from "@/lib/ai-prompt";

export const getSettings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data } = await context.supabase
      .from("user_settings")
      .select("*")
      .eq("user_id", context.userId)
      .maybeSingle();
    const mask = (v: string | null) => (v ? `••••••${v.slice(-4)}` : null);
    const row = (data ?? {}) as Record<string, string | null>;
    return {
      default_model: data?.default_model ?? "google/gemini-3.6-flash",
      gemini_key: mask(data?.gemini_key ?? null),
      perplexity_key: mask(data?.perplexity_key ?? null),
      openai_key: mask(data?.openai_key ?? null),
      anthropic_key: mask(data?.anthropic_key ?? null),
      custom_ai_key: mask(row["custom_ai_key"] ?? null),
      custom_ai_base_url: row["custom_ai_base_url"] ?? null,
      custom_ai_models: row["custom_ai_models"] ?? null,

      osint_worker_url: row["osint_worker_url"] ?? null,
      osint_worker_secret: mask(row["osint_worker_secret"] ?? null),
      row_timeout_seconds: Number(row["row_timeout_seconds"] ?? 240),
      batch_size: row["batch_size"] === null || row["batch_size"] === undefined ? null : Number(row["batch_size"]),
      default_batch_size: 2,
      email_sender_domain: row["email_sender_domain"] ?? null,
      email_from_local: row["email_from_local"] ?? null,
      email_sender_name: row["email_sender_name"] ?? null,
      email_reply_to: row["email_reply_to"] ?? null,
      email_daily_cap:
        row["email_daily_cap"] === null || row["email_daily_cap"] === undefined ? null : Number(row["email_daily_cap"]),
      email_throttle_seconds:
        row["email_throttle_seconds"] === null || row["email_throttle_seconds"] === undefined
          ? null
          : Number(row["email_throttle_seconds"]),
      email_dry_run: (row as unknown as Record<string, boolean | null>)["email_dry_run"] ?? true,
    };
  });

export const saveSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: Record<string, string | null>) => input)
  .handler(async ({ data, context }) => {
    const patch: Record<string, unknown> = { user_id: context.userId };
    for (const field of [
      "gemini_key",
      "perplexity_key",
      "openai_key",
      "anthropic_key",
      "custom_ai_key",
      "osint_worker_secret",
    ]) {
      const value = data[field];
      if (typeof value === "string" && value.trim() && !value.includes("•")) patch[field] = value.trim();
      if (value === null) patch[field] = null;
    }
    if ("custom_ai_base_url" in data) {
      const raw = data["custom_ai_base_url"];
      const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
      if (trimmed && !/^https?:\/\//i.test(trimmed)) {
        throw new Error("The AI service address must start with http:// or https:// (e.g. https://api.mammouth.ai/v1)");
      }
      patch["custom_ai_base_url"] = trimmed || null;
    }
    if ("custom_ai_models" in data) {
      const raw = data["custom_ai_models"];
      const cleaned =
        typeof raw === "string"
          ? raw.split(/[\n,]+/).map((m) => m.trim()).filter(Boolean).slice(0, 40).join(", ")
          : "";
      patch["custom_ai_models"] = cleaned || null;
    }

    const workerUrl = data["osint_worker_url"];
    if (typeof workerUrl === "string") {
      const trimmed = workerUrl.trim().replace(/\/$/, "");
      if (trimmed && !/^https?:\/\//i.test(trimmed)) throw new Error("Worker URL must start with http:// or https://");
      patch["osint_worker_url"] = trimmed || null;
    }
    if (workerUrl === null) patch["osint_worker_url"] = null;
    if (data["default_model"]) patch["default_model"] = data["default_model"];
    if (data["row_timeout_seconds"]) {
      const seconds = parseDurationToSeconds(data["row_timeout_seconds"] as string);
      if (seconds === null || !Number.isFinite(seconds)) {
        throw new Error('Could not read that duration. Try formats like "120s", "2m", "1h 30m" or "2:30".');
      }
      if (seconds < MIN_ROW_TIMEOUT_SECONDS || seconds > MAX_ROW_TIMEOUT_SECONDS) {
        throw new Error("Per-company deadline must be between 30 seconds and 1 hour.");
      }
      patch["row_timeout_seconds"] = seconds;
    }
    if ("batch_size" in data) {
      const raw = data["batch_size"];
      if (raw === null || (typeof raw === "string" && !raw.trim())) {
        patch["batch_size"] = null; // fall back to the system default
      } else {
        const n = Number(raw);
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 25) {
          throw new Error("Rows processed at once must be a whole number between 1 and 25 (leave empty for automatic).");
        }
        patch["batch_size"] = n;
      }
    }
    // ---- Email sending settings (all editable from the front end) ----
    const cleanDomain = (v: string) =>
      v.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^@/, "");
    if ("email_sender_domain" in data) {
      const raw = data["email_sender_domain"];
      if (raw === null || (typeof raw === "string" && !raw.trim())) patch["email_sender_domain"] = null;
      else {
        const d = cleanDomain(raw as string);
        if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new Error("Enter a valid sender domain, e.g. notify.yourcompany.com");
        patch["email_sender_domain"] = d;
      }
    }
    if ("email_from_local" in data) {
      const raw = data["email_from_local"];
      if (raw === null || (typeof raw === "string" && !raw.trim())) patch["email_from_local"] = null;
      else {
        const local = (raw as string).trim().toLowerCase().split("@")[0] ?? "";
        if (!/^[a-z0-9._-]{1,64}$/.test(local)) throw new Error("Sender address can only use letters, numbers, dots, dashes and underscores.");
        patch["email_from_local"] = local;
      }
    }
    if ("email_sender_name" in data) {
      const raw = data["email_sender_name"];
      patch["email_sender_name"] = typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 120) : null;
    }
    if ("email_reply_to" in data) {
      const raw = data["email_reply_to"];
      if (raw === null || (typeof raw === "string" && !raw.trim())) patch["email_reply_to"] = null;
      else {
        const email = (raw as string).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error("Reply-to must be a valid email address.");
        patch["email_reply_to"] = email;
      }
    }
    for (const [field, min, max, label] of [
      ["email_daily_cap", 1, 100000, "Daily send cap"],
      ["email_throttle_seconds", 0, 3600, "Delay between emails"],
    ] as const) {
      if (!(field in data)) continue;
      const raw = data[field];
      if (raw === null || (typeof raw === "string" && !raw.trim())) {
        patch[field] = null;
        continue;
      }
      const n = Number(raw);
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number between ${min} and ${max}.`);
      patch[field] = n;
    }
    if ("email_dry_run" in data) {
      patch["email_dry_run"] = data["email_dry_run"] === "true" || (data["email_dry_run"] as unknown) === true;
    }

    const { error } = await context.supabase
      .from("user_settings")
      .upsert(patch as never, { onConflict: "user_id" });
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const testWorker = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { url?: string | null; secret?: string | null }) => input)
  .handler(async ({ data, context }) => {
    const { data: row } = await context.supabase
      .from("user_settings")
      .select("*")
      .eq("user_id", context.userId)
      .maybeSingle();
    const stored = (row ?? {}) as Record<string, string | null>;
    const base = (data.url?.trim() || stored["osint_worker_url"] || "").replace(/\/$/, "");
    const secret = data.secret?.trim() || stored["osint_worker_secret"] || null;
    if (!base) return { ok: false, message: "No worker URL configured." };
    if (!/^https?:\/\//i.test(base)) return { ok: false, message: "Worker URL must start with http:// or https://" };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30_000);
      const started = Date.now();
      const res = await fetch(`${base}/render`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "ngrok-skip-browser-warning": "true",
          "user-agent": "RECYC-OSINT/1.0",
          ...(secret ? { "x-worker-secret": secret } : {}),
        },
        body: JSON.stringify({ url: "https://example.com" }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          message: secret
            ? `Worker rejected the secret (${res.status}). It must match WORKER_SECRET on the worker exactly — or clear both if the worker has none.`
            : `Worker requires a secret (${res.status}). Enter the same value as WORKER_SECRET on your worker and try again.`,
        };
      }
      if (res.status === 404) return { ok: false, message: "Worker reachable but /render was not found (404). Check the URL has no extra path." };
      if (!res.ok) return { ok: false, message: `Worker responded ${res.status}. Check the worker logs.` };
      const json = (await res.json()) as { html?: string; text?: string };
      const body = json.html ?? json.text ?? "";
      if (!body) return { ok: false, message: "Worker replied but returned no html/text field." };
      return {
        ok: true,
        message: `Worker OK · ${body.length.toLocaleString()} chars in ${Date.now() - started} ms`,
      };
    } catch (e) {
      return { ok: false, message: `Could not reach worker: ${(e as Error).message}` };
    }
  });

export const getProfile = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data } = await context.supabase
      .from("profiles")
      .select("*")
      .eq("id", context.userId)
      .maybeSingle();
    return data ?? { id: context.userId, full_name: null, email: null };
  });

export const updateProfile = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { full_name: string }) => input)
  .handler(async ({ data, context }) => {
    const { error } = await context.supabase
      .from("profiles")
      .update({ full_name: data.full_name.slice(0, 120) })
      .eq("id", context.userId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/** The user's saved AI prompts (up to MAX_AI_PROMPTS) and which one is active (null = built-in). */
export const getAiPrompts = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ available: boolean; prompts: SavedAiPrompt[]; activeId: string | null }> => {
    const { data, error } = await (context.supabase as any)
      .from("user_settings")
      .select("ai_prompts,active_ai_prompt_id")
      .eq("user_id", context.userId)
      .maybeSingle();
    if (error) return { available: false, prompts: [], activeId: null };
    const prompts = readSavedPrompts(data?.ai_prompts);
    const activeId = prompts.some((p) => p.id === data?.active_ai_prompt_id) ? (data.active_ai_prompt_id as string) : null;
    return { available: true, prompts, activeId };
  });

export const saveAiPrompts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { prompts: SavedAiPrompt[]; activeId: string | null }) => {
    if (!Array.isArray(input?.prompts)) throw new Error("prompts missing");
    if (input.prompts.length > MAX_AI_PROMPTS) throw new Error(`At most ${MAX_AI_PROMPTS} prompts`);
    for (const p of input.prompts) {
      if (!p.body?.trim()) throw new Error(`"${p.name || "Prompt"}" is empty`);
      if (p.body.length > MAX_AI_PROMPT_CHARS) throw new Error(`"${p.name}" is longer than ${MAX_AI_PROMPT_CHARS} characters`);
    }
    return input;
  })
  .handler(async ({ data, context }) => {
    const prompts = readSavedPrompts(data.prompts);
    const activeId = data.activeId && prompts.some((p) => p.id === data.activeId) ? data.activeId : null;
    const { error } = await (context.supabase as any)
      .from("user_settings")
      .upsert({ user_id: context.userId, ai_prompts: prompts, active_ai_prompt_id: activeId }, { onConflict: "user_id" });
    if (error) {
      if (/ai_prompts|active_ai_prompt_id/.test(error.message))
        throw new Error("Run supabase/migrations/20261210120000_user_ai_prompts.sql in the Supabase SQL editor first.");
      throw new Error(error.message);
    }
    return { ok: true, prompts, activeId };
  });

export const createJob = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      name: string;
      file_name: string;
      model: string;
      targets: Record<string, unknown>;
      start_row: number;
      end_row: number;
      /** Column names of the uploaded file, preserved for exports. */
      source_headers?: string[];
    }) => input,
  )
  .handler(async ({ data, context }) => {
    // The AI instructions active in Settings go with the batch, so every row of it
    // (web app or runner) uses the same prompt even if Settings change later.
    const targets: Record<string, unknown> = { ...data.targets };
    delete targets["aiPrompt"];
    delete targets["aiPromptName"];
    const { data: promptSettings, error: promptError } = await (context.supabase as any)
      .from("user_settings")
      .select("ai_prompts,active_ai_prompt_id")
      .eq("user_id", context.userId)
      .maybeSingle();
    if (!promptError && promptSettings?.active_ai_prompt_id) {
      const active = readSavedPrompts(promptSettings.ai_prompts).find((p) => p.id === promptSettings.active_ai_prompt_id);
      if (active) {
        targets["aiPrompt"] = active.body;
        targets["aiPromptName"] = active.name;
      }
    }
    const { data: job, error } = await context.supabase
      .from("batch_jobs")
      .insert({
        user_id: context.userId,
        name: data.name.slice(0, 160),
        file_name: data.file_name.slice(0, 200),
        model: data.model,
        targets: targets as never,
        start_row: data.start_row,
        end_row: data.end_row,
        source_headers: (data.source_headers ?? []).slice(0, 60),
        status: "draft",
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    return { id: job.id as string };
  });

/** Rows are uploaded in chunks so files with tens of thousands of rows work. */
export const appendJobRows = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      job_id: string;
      rows: {
        row_index: number;
        neq: string | null;
        company_name: string;
        postal_code: string | null;
        city: string | null;
        source_row?: Record<string, string>;
      }[];
    }) => input,
  )
  .handler(async ({ data, context }) => {
    if (data.rows.length > 1000) throw new Error("Chunk too large (max 1000 rows).");
    const payload = data.rows.map((r) => ({
      ...r,
      company_name: r.company_name.slice(0, 300),
      source_row: r.source_row ?? {},
      job_id: data.job_id,
      user_id: context.userId,
    }));
    const { error } = await context.supabase
      .from("job_rows")
      .upsert(payload, { onConflict: "job_id,row_index", ignoreDuplicates: true });

    if (error) throw new Error(error.message);
    return { inserted: payload.length };
  });

export const startJob = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string }) => input)
  .handler(async ({ data, context }) => {
    const { count } = await context.supabase
      .from("job_rows")
      .select("id", { count: "exact", head: true })
      .eq("job_id", data.job_id);
    const { error } = await context.supabase
      .from("batch_jobs")
      .update({
        status: "running",
        total_rows: count ?? 0,
        started_at: new Date().toISOString(),
        paused_reason: null,
        error: null,
        lease_until: null,
      })
      .eq("id", data.job_id)
      .eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    await context.supabase.from("job_logs").insert({
      job_id: data.job_id,
      user_id: context.userId,
      message: `Batch queued with ${count ?? 0} rows.`,
    });
    return { ok: true, total: count ?? 0 };
  });

export const setJobStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string; status: "running" | "paused" | "stopped" }) => input)
  .handler(async ({ data, context }) => {
    const { error } = await context.supabase
      .from("batch_jobs")
      .update({
        status: data.status,
        lease_until: null,
        ...(data.status === "running" ? { paused_reason: null, error: null } : {}),
      })
      .eq("id", data.job_id)
      .eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const deleteJob = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string }) => input)
  .handler(async ({ data, context }) => {
    await context.supabase.from("batch_jobs").delete().eq("id", data.job_id).eq("user_id", context.userId);
    return { ok: true };
  });

export const listJobs = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data } = await context.supabase
      .from("batch_jobs")
      .select("*")
      .eq("user_id", context.userId)
      .order("created_at", { ascending: false })
      .limit(100);
    return data ?? [];
  });

/**
 * Lightweight batch status, polled by the batch page. It deliberately does NOT
 * return logs or contacts any more: shipping 400 log lines and 300 contacts
 * (with their HTML evidence) every 2 seconds was the main source of database
 * and page lag. Records, their logs and the raw log stream are loaded by the
 * paginated functions below, only when they are on screen.
 */
export const getJob = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string }) => input)
  .handler(async ({ data, context }) => {
    const [jobRes, activeRes] = await Promise.all([
      context.supabase
        .from("batch_jobs")
        .select("*")
        .eq("id", data.job_id)
        .eq("user_id", context.userId)
        .maybeSingle(),
      context.supabase
        .from("job_rows")
        .select("id,row_index,company_name,claimed_at,heartbeat_at,attempts")
        .eq("job_id", data.job_id)
        .eq("status", "processing")
        .order("row_index", { ascending: true })
        .limit(MAX_PARALLEL_ROWS),
    ]);
    return {
      job: jobRes.data,
      activeRows: activeRes.data ?? [],
    };
  });

/** True when a query failed only because the optional `row_no` column is not migrated yet. */
function isMissingRowNo(error: any): boolean {
  if (!error) return false;
  const text = `${error.code ?? ""} ${error.message ?? ""}`;
  return /42703|PGRST204|row_no/i.test(text);
}

/**
 * Raw execution log stream. First call (no after_id) returns the newest
 * `limit` lines; later calls return only lines newer than `after_id`, so the
 * page never re-downloads what it already has.
 */
export const getJobLogs = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string; after_id?: number | null; limit?: number }) => input)
  .handler(async ({ data, context }) => {
    const limit = Math.min(500, Math.max(1, data.limit ?? 200));
    if (data.after_id) {
      const { data: rows, error } = await context.supabase
        .from("job_logs")
        .select("id,created_at,level,message")
        .eq("job_id", data.job_id)
        .gt("id", data.after_id)
        .order("id", { ascending: true })
        .limit(limit);
      if (error) throw new Error(error.message);
      return { logs: rows ?? [] };
    }
    const { data: rows, error } = await context.supabase
      .from("job_logs")
      .select("id,created_at,level,message")
      .eq("job_id", data.job_id)
      .order("id", { ascending: false })
      .limit(limit);
    if (error) throw new Error(error.message);
    return { logs: (rows ?? []).reverse() };
  });

const RECORD_CONTACT_COLUMNS =
  "id, company_name, neq, executive_name, title, email, phone, domain, address, verification_status, confidence, source, email_type, created_at";

/**
 * Every record of a batch (not just the recent ones), paginated. Each record
 * comes with a light summary of the contacts saved for it; the full evidence
 * and step-by-step log of one record is fetched by getJobRecordDetail when the
 * user opens it.
 */
export const listJobRecords = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      job_id: string;
      offset?: number;
      limit?: number;
      status?: "all" | "done" | "failed" | "queued" | "processing";
      search?: string;
      order?: "recent" | "row";
    }) => input,
  )
  .handler(async ({ data, context }) => {
    const limit = Math.min(50, Math.max(1, data.limit ?? 25));
    const offset = Math.max(0, data.offset ?? 0);
    let query = context.supabase
      .from("job_rows")
      .select("id,row_index,neq,company_name,city,postal_code,status,attempts,error,processed_at,claimed_at", {
        count: "exact",
      })
      .eq("job_id", data.job_id)
      .eq("user_id", context.userId);
    if (data.status && data.status !== "all") query = query.eq("status", data.status);
    const s = (data.search ?? "").replace(/[%,()*]/g, "").trim().slice(0, 120);
    if (s) query = query.or(`company_name.ilike.%${s}%,neq.ilike.%${s}%`);
    query =
      data.order === "row"
        ? query.order("row_index", { ascending: true })
        : query
            .order("claimed_at", { ascending: false, nullsFirst: false })
            .order("row_index", { ascending: true });
    const { data: rows, count, error } = await query.range(offset, offset + limit - 1);
    if (error) throw new Error(error.message);
    const list = (rows ?? []) as any[];

    const names = [...new Set(list.map((r) => String(r.company_name ?? "")).filter(Boolean))];
    let contacts: any[] = [];
    if (names.length) {
      const { data: found, error: cErr } = await context.supabase
        .from("contacts")
        .select(RECORD_CONTACT_COLUMNS)
        .eq("job_id", data.job_id)
        .eq("user_id", context.userId)
        .in("company_name", names)
        .limit(1000);
      if (cErr) throw new Error(cErr.message);
      contacts = found ?? [];
    }
    return {
      total: count ?? 0,
      records: list.map((r) => ({
        ...r,
        contacts: contacts.filter((c) => c.company_name === r.company_name),
      })),
    };
  });

/** Full detail of one record: its complete step-by-step log and saved contacts with evidence. */
export const getJobRecordDetail = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string; row_index: number; company_name: string }) => input)
  .handler(async ({ data, context }) => {
    const rowNo = Math.max(0, Math.floor(data.row_index)) + 1;
    const fetchLogs = async (useColumn: boolean) => {
      let q = context.supabase
        .from("job_logs")
        .select("id,created_at,level,message")
        .eq("job_id", data.job_id)
        .eq("user_id", context.userId);
      // `row_no` comes from the optional migration; typed loosely so the code
      // still compiles (and falls back to a LIKE match) before it is applied.
      q = useColumn ? (q as any).eq("row_no", rowNo) : q.like("message", `[${rowNo}] %`);
      return q.order("id", { ascending: true }).limit(1000);
    };
    let logsRes = await fetchLogs(true);
    if (logsRes.error && isMissingRowNo(logsRes.error)) logsRes = await fetchLogs(false);
    if (logsRes.error) throw new Error(logsRes.error.message);

    const { data: contacts, error } = await context.supabase
      .from("contacts")
      .select(
        "id, company_name, neq, executive_name, title, email, phone, domain, address, verification_status, confidence, source, email_type, verification_details, registry_url, linkedin_url, facebook_url, created_at",
      )
      .eq("job_id", data.job_id)
      .eq("user_id", context.userId)
      .eq("company_name", data.company_name)
      .limit(50);
    if (error) throw new Error(error.message);
    return { logs: logsRes.data ?? [], contacts: contacts ?? [] };
  });

/**
 * Export helper: every log line of a batch, oldest first, in pages small
 * enough for a serverless response (~2 MB). Call again with next_after_id
 * until it is null.
 */
export const exportJobLogsPage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string; after_id?: number | null }) => input)
  .handler(async ({ data, context }) => {
    const out: { id: number; created_at: string; level: string; message: string }[] = [];
    let after = data.after_id ?? 0;
    let bytes = 0;
    // 500-line pages, stopping at ~1.5 MB so one response stays well under
    // serverless body limits even when log lines carry long source previews.
    const PAGE = 500;
    for (let page = 0; page < 8; page++) {
      const { data: rows, error } = await context.supabase
        .from("job_logs")
        .select("id,created_at,level,message")
        .eq("job_id", data.job_id)
        .eq("user_id", context.userId)
        .gt("id", after)
        .order("id", { ascending: true })
        .limit(PAGE);
      if (error) throw new Error(error.message);
      const list = (rows ?? []) as typeof out;
      for (const r of list) bytes += (r.message?.length ?? 0) + 64;
      out.push(...list);
      if (list.length < PAGE) return { logs: out, next_after_id: null as number | null };
      after = list[list.length - 1]!.id;
      if (bytes > 1_500_000) break;
    }
    return { logs: out, next_after_id: after as number | null };
  });

/** Export helper: every queued row of a batch (no source data), 1,000 per call. */
export const exportJobRowsPage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string; offset?: number; with_source?: boolean }) => input)
  .handler(async ({ data, context }) => {
    const offset = Math.max(0, data.offset ?? 0);
    const base = context.supabase.from("job_rows");
    const query = data.with_source
      ? base.select("row_index,neq,company_name,city,postal_code,status,attempts,error,claimed_at,processed_at,source_row")
      : base.select("row_index,neq,company_name,city,postal_code,status,attempts,error,claimed_at,processed_at");
    const { data: rows, error } = await query
      .eq("job_id", data.job_id)
      .eq("user_id", context.userId)
      .order("row_index", { ascending: true })
      .range(offset, offset + 999);
    if (error) throw new Error(error.message);
    const list = rows ?? [];
    return { rows: list, next_offset: list.length < 1000 ? null : offset + list.length };
  });

/**
 * What a batch has found so far: rows by status, and per company whether an email
 * (a person's own or a company mailbox), a phone and a website were found.
 */
export const jobResultStats = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string }) => input)
  .handler(async ({ data, context }) => {
    const sb = context.supabase;
    const { data: job } = await sb
      .from("batch_jobs")
      .select("id,total_rows,targets")
      .eq("id", data.job_id)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (!job) throw new Error("Batch not found");
    const count = async (status: string) => {
      const { count: n } = await sb
        .from("job_rows")
        .select("id", { count: "exact", head: true })
        .eq("job_id", data.job_id)
        .eq("status", status);
      return n ?? 0;
    };
    const [done, failed, queued, processing] = await Promise.all([
      count("done"),
      count("failed"),
      count("queued"),
      count("processing"),
    ]);
    const contacts = await fetchAllRows<any>(
      () =>
        sb
          .from("contacts")
          .select("neq,company_name,city,postal_code,email,phone,domain,executive_name,verification_status")
          .eq("job_id", data.job_id)
          .eq("user_id", context.userId)
          .order("id", { ascending: true }),
      400_000,
    );
    type Found = { personal: boolean; generic: boolean; verified: boolean; phone: boolean; domain: boolean; person: boolean };
    const byCompany = new Map<string, Found>();
    for (const c of contacts) {
      const key = c.neq ? `neq:${c.neq}` : `name:${String(c.company_name ?? "").toLowerCase()}|${c.postal_code ?? ""}|${c.city ?? ""}`;
      const f = byCompany.get(key) ?? { personal: false, generic: false, verified: false, phone: false, domain: false, person: false };
      if (c.email) {
        if (isRoleMailbox(c.email)) f.generic = true;
        else f.personal = true;
        if (c.verification_status === "Verified" || c.verification_status === "MX Verified") f.verified = true;
      }
      if (c.phone) f.phone = true;
      if (c.domain) f.domain = true;
      if (c.executive_name && !/^Direction - /.test(String(c.executive_name))) f.person = true;
      byCompany.set(key, f);
    }
    let anyEmail = 0, personal = 0, genericOnly = 0, verified = 0, phone = 0, domain = 0, person = 0, resolved = 0;
    for (const f of byCompany.values()) {
      if (f.personal || f.generic) anyEmail += 1;
      if (f.personal) personal += 1;
      else if (f.generic) genericOnly += 1;
      if (f.verified) verified += 1;
      if (f.phone) phone += 1;
      if (f.domain) domain += 1;
      if (f.person) person += 1;
      if (f.personal || f.generic || f.phone || f.domain) resolved += 1;
    }
    const targets = (job.targets ?? {}) as Record<string, unknown>;
    return {
      rows: { total: job.total_rows ?? done + failed + queued + processing, done, failed, queued, processing },
      companies: {
        withResults: byCompany.size,
        resolved,
        notFound: Math.max(0, done - resolved),
        anyEmail,
        personalEmail: personal,
        genericEmailOnly: genericOnly,
        verifiedEmail: verified,
        phone,
        domain,
        namedPerson: person,
      },
      contactsSaved: contacts.length,
      upload: (targets["uploadStats"] ?? null) as null | {
        fileLines: number;
        duplicateLines: number;
        companies: number;
        skippedNoName: number;
        inFile: { contact: number; email: number; phone: number; website: number };
        selected: number;
      },
    };
  });

/** Client-side pump: processes one bounded batch while the dashboard is open. */
export const pumpJob = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string }) => input)
  .handler(async ({ data, context }) => {
    const { data: owned } = await context.supabase
      .from("batch_jobs")
      .select("id")
      .eq("id", data.job_id)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (!owned) throw new Error("Job not found.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { processJobBatch } = await import("./enrich.server");
    return processJobBatch(supabaseAdmin as never, data.job_id);
  });

/**
 * Per-batch "rows processed at the same time", chosen in the web app (also
 * while the batch runs). Stored in batch_jobs.targets, so the in-app processor
 * and the dedicated runner both pick it up within seconds.
 * null = follow the Settings page value again. Not allowed on finished batches.
 */
export const setJobParallelRows = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { job_id: string; parallel_rows: number | null }) => input)
  .handler(async ({ data, context }) => {
    const n = data.parallel_rows;
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > MAX_PARALLEL_ROWS)) {
      throw new Error(`Rows at the same time must be a whole number between 1 and ${MAX_PARALLEL_ROWS}.`);
    }
    const { data: job, error } = await context.supabase
      .from("batch_jobs")
      .select("id,status,targets")
      .eq("id", data.job_id)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!job) throw new Error("Job not found.");
    if (job.status === "completed" || job.status === "stopped") {
      throw new Error("This batch is finished; there is nothing left to process.");
    }
    const targets = { ...((job.targets as Record<string, unknown> | null) ?? {}) };
    if (n === null) delete targets["parallelRows"];
    else targets["parallelRows"] = n;
    const { error: saveError } = await context.supabase
      .from("batch_jobs")
      .update({ targets: targets as never })
      .eq("id", data.job_id)
      .eq("user_id", context.userId);
    if (saveError) throw new Error(saveError.message);
    await context.supabase.from("job_logs").insert({
      job_id: data.job_id,
      user_id: context.userId,
      message:
        n === null
          ? "Rows processed at the same time: back to the Settings value (changed from the web app)"
          : `Rows processed at the same time set to ${n} (changed from the web app)`,
    });
    return { ok: true, parallel_rows: n };
  });

export type RunnerBackend = {
  url: string;
  active: number;
  total: number;
  errors: number;
  down: boolean;
  last_seconds: number;
};
export type RunnerInfo = {
  id: string;
  hostname: string;
  label: string | null;
  status: string;
  online: boolean;
  max_concurrency: number;
  active_rows: number;
  rows_done: number;
  rows_failed: number;
  last_seen: string;
  backends: RunnerBackend[];
  slurm_job_id: string | null;
  /** Database protection seen by the runner: ok | slow | down | full. */
  db_state: string | null;
  db_cap: number | null;
  db_usage_mb: number | null;
  db_limit_mb: number | null;
};

/**
 * Dedicated runners (supercomputer / server / Colab) seen in the last 10
 * minutes. `available: false` when the runner migration is not applied yet.
 */
export const getRunnerStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ available: boolean; runners: RunnerInfo[] }> => {
    const since = new Date(Date.now() - 10 * 60_000).toISOString();
    const { data, error } = await (context.supabase as any)
      .from("worker_runners")
      .select("id,user_id,hostname,label,status,max_concurrency,active_rows,rows_done,rows_failed,last_seen,backends,meta")
      .gt("last_seen", since)
      .order("last_seen", { ascending: false })
      .limit(10);
    if (error) return { available: false, runners: [] };
    // Only runners that take THIS user's batches (see runnerServesUser).
    const { data: mySettings } = await (context.supabase as any)
      .from("user_settings")
      .select("osint_worker_url")
      .eq("user_id", context.userId)
      .maybeSingle();
    const myUrl = (mySettings as { osint_worker_url?: string | null } | null)?.osint_worker_url ?? null;
    const now = Date.now();
    const mine = ((data ?? []) as any[]).filter((r) => runnerServesUser(r, context.userId, myUrl));
    const runners: RunnerInfo[] = mine.map((r) => ({
      id: String(r.id),
      hostname: String(r.hostname ?? ""),
      label: r.label ?? null,
      status: String(r.status ?? "offline"),
      online: r.status !== "offline" && now - new Date(r.last_seen).getTime() < RUNNER_ONLINE_WINDOW_MS,
      max_concurrency: Number(r.max_concurrency ?? 0),
      active_rows: Number(r.active_rows ?? 0),
      rows_done: Number(r.rows_done ?? 0),
      rows_failed: Number(r.rows_failed ?? 0),
      last_seen: String(r.last_seen),
      backends: Array.isArray(r.backends)
        ? (r.backends as any[]).map((b) => ({
            url: String(b.url ?? ""),
            active: Number(b.active ?? 0),
            total: Number(b.total ?? 0),
            errors: Number(b.errors ?? 0),
            down: Boolean(b.down),
            last_seconds: Number(b.last_seconds ?? 0),
          }))
        : [],
      slurm_job_id: r.meta?.slurm_job_id ? String(r.meta.slurm_job_id) : null,
      db_state: r.meta?.db_state ? String(r.meta.db_state) : null,
      db_cap: Number.isFinite(Number(r.meta?.db_cap)) && r.meta?.db_cap !== null ? Number(r.meta.db_cap) : null,
      db_usage_mb: Number.isFinite(Number(r.meta?.db_usage_mb)) && r.meta?.db_usage_mb !== null ? Number(r.meta.db_usage_mb) : null,
      db_limit_mb: Number.isFinite(Number(r.meta?.db_limit_mb)) && r.meta?.db_limit_mb !== null ? Number(r.meta.db_limit_mb) : null,
    }));
    return { available: true, runners };
  });

type ContactFilters = {
  search?: string;
  status?: string;
  min_score?: number;
  job_id?: string;
};

const STATUS_MAP: Record<string, string> = {
  verified: "Verified",
  mx_verified: "MX Verified",
  unverified: "Unverified",
  invalid: "Invalid",
};

function applyContactFilters(query: any, filters: ContactFilters) {
  if (filters.search) {
    const s = filters.search.replace(/[%,()]/g, "").slice(0, 120);
    if (s) {
      query = query.or(
        `company_name.ilike.%${s}%,executive_name.ilike.%${s}%,email.ilike.%${s}%,neq.ilike.%${s}%`,
      );
    }
  }
  if (filters.status && filters.status !== "all") {
    query = query.eq("verification_status", STATUS_MAP[filters.status] ?? filters.status);
  }
  if (filters.min_score && filters.min_score > 0) query = query.gte("confidence", filters.min_score);
  if (filters.job_id) query = query.eq("job_id", filters.job_id);
  return query;
}

export const listContacts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: ContactFilters & { limit?: number; offset?: number }) => input)
  .handler(async ({ data, context }) => {
    const limit = Math.min(100, Math.max(1, data.limit ?? 25));
    const offset = Math.max(0, data.offset ?? 0);
    let query = context.supabase
      .from("contacts")
      .select("*", { count: "exact" })
      .eq("user_id", context.userId);
    query = applyContactFilters(query, data);
    const { data: rows, count } = await query
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    return {
      rows: (rows ?? []).map((r: any) => ({
        ...r,
        found_email: r.email,
        confidence_score: r.confidence,
        discovery_source: r.source,
        employee_code:
          employeeBandFromSourceRow(
            r.source_row && typeof r.source_row === "object"
              ? (r.source_row as Record<string, unknown>)
              : {},
          ) ?? "N",
      })),
      count: count ?? 0,
    };
  });



type ContactReference = { url: string; host: string; score: number; tier?: string };

/** Reference links captured while enriching, sorted strongest domain first. */
function referencesOf(row: { verification_details?: unknown }): ContactReference[] {
  const details = (row.verification_details ?? {}) as Record<string, unknown>;
  const refs = Array.isArray(details["references"]) ? (details["references"] as ContactReference[]) : [];
  return refs.filter((r) => r && typeof r.url === "string");
}

function sourceScoreOf(row: { verification_details?: unknown }): number {
  const details = (row.verification_details ?? {}) as Record<string, unknown>;
  const stored = Number(details["source_score"] ?? 0);
  if (stored > 0) return Math.round(stored);
  return collectiveScore(referencesOf(row).map((r) => ({ host: r.host, score: r.score, tier: r.tier ?? "" })));
}


export const deleteContacts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { ids?: string[]; all?: boolean } & ContactFilters) => input)
  .handler(async ({ data, context }) => {
    if (data.all) {
      let query = context.supabase.from("contacts").delete().eq("user_id", context.userId);
      query = applyContactFilters(query, data);
      const { error } = await query;
      if (error) throw new Error(error.message);
      return { ok: true };
    }
    const ids = (data.ids ?? []).slice(0, 5000);
    if (!ids.length) return { ok: true, deleted: 0 };
    const { error } = await context.supabase
      .from("contacts")
      .delete()
      .eq("user_id", context.userId)
      .in("id", ids);
    if (error) throw new Error(error.message);
    return { ok: true, deleted: ids.length };
  });

/** One-off cleanup: applies the website/email guard to every saved contact. */
export const cleanupContactWebsites = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { guardRow, sharedDomainAllowed } = await import("./domain-guard");
    const rows = await fetchAllRows<any>(() =>
      context.supabase
        .from("contacts")
        .select("id, company_name, domain, email, phone, confidence, verification_status, created_at")
        .eq("user_id", context.userId)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true }),
    );
    const kept = new Map<string, { company_name: string; phone: string | null }[]>();
    let websites = 0;
    let emails = 0;
    for (const r of rows) {
      const g = guardRow({ company_name: r.company_name, domain: r.domain, email: r.email });
      let domain = g.domain;
      let email = g.email;
      if (domain) {
        const others = (kept.get(domain) ?? []).filter((o) => o.company_name !== r.company_name);
        if (others.length && !sharedDomainAllowed(domain, r.company_name, others, r.phone)) {
          if (email?.endsWith(`@${domain}`)) email = null;
          domain = null;
        } else {
          kept.set(domain, [...(kept.get(domain) ?? []), { company_name: r.company_name, phone: r.phone }]);
        }
      }
      if (domain === r.domain && email === r.email) continue;
      if (domain !== r.domain) websites++;
      if (email !== r.email) emails++;
      const patch: { domain: string | null; email: string | null; confidence?: number; verification_status?: string } = { domain, email };
      if (r.email && !email) {
        patch.confidence = Math.min(r.confidence ?? 0, 1);
        patch.verification_status = "Unverified";
      }
      const { error: upErr } = await context.supabase.from("contacts").update(patch).eq("id", r.id).eq("user_id", context.userId);
      if (upErr) throw new Error(upErr.message);
    }
    return { scanned: rows.length, websites, emails };
  });

type RowKey = { neq?: string | null; company_name: string };

const keyOf = (r: { neq?: string | null; company_name?: string | null }) =>
  (r.neq && String(r.neq).trim()) || String(r.company_name ?? "").trim().toLowerCase();

/** Tells the UI which of the incoming rows were already enriched before. */
export const findAlreadyChecked = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { keys: RowKey[] }) => input)
  .handler(async ({ data, context }) => {
    const keys = (data.keys ?? []).slice(0, 20000);
    if (!keys.length) return { matched: [] as string[] };
    const neqs = [...new Set(keys.map((k) => (k.neq ?? "").trim()).filter(Boolean))];
    const names = [...new Set(keys.map((k) => k.company_name.trim()).filter(Boolean))];
    const matched = new Set<string>();
    const CH = 200;
    for (let i = 0; i < neqs.length; i += CH) {
      const { data: rows } = await context.supabase
        .from("contacts")
        .select("neq,company_name")
        .eq("user_id", context.userId)
        .in("neq", neqs.slice(i, i + CH));
      for (const r of rows ?? []) matched.add(keyOf(r as any));
    }
    for (let i = 0; i < names.length; i += CH) {
      const { data: rows } = await context.supabase
        .from("contacts")
        .select("neq,company_name")
        .eq("user_id", context.userId)
        .in("company_name", names.slice(i, i + CH));
      for (const r of rows ?? []) {
        matched.add(keyOf(r as any));
        matched.add(String((r as any).company_name ?? "").trim().toLowerCase());
      }
    }
    return { matched: [...matched] };
  });

/** Removes the previous results for these rows so a re-check replaces them. */
export const purgeCheckedKeys = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { keys: RowKey[] }) => input)
  .handler(async ({ data, context }) => {
    const keys = (data.keys ?? []).slice(0, 20000);
    const neqs = [...new Set(keys.map((k) => (k.neq ?? "").trim()).filter(Boolean))];
    const names = [...new Set(keys.map((k) => k.company_name.trim()).filter(Boolean))];
    const CH = 200;
    for (let i = 0; i < neqs.length; i += CH) {
      await context.supabase
        .from("contacts")
        .delete()
        .eq("user_id", context.userId)
        .in("neq", neqs.slice(i, i + CH));
    }
    for (let i = 0; i < names.length; i += CH) {
      await context.supabase
        .from("contacts")
        .delete()
        .eq("user_id", context.userId)
        .in("company_name", names.slice(i, i + CH));
    }
    return { ok: true };
  });

/**
 * Re-runs the full pipeline for contacts that were already enriched.
 * Without `replace: true` it only reports what would be overwritten, so the UI
 * can ask "this row was already checked — check again and replace?".
 */
export const recheckContacts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { ids: string[]; replace?: boolean }) => input)
  .handler(async ({ data, context }) => {
    const ids = (data.ids ?? []).slice(0, 500);
    if (!ids.length) throw new Error("Select at least one contact to re-check.");
    const { data: contacts } = await context.supabase
      .from("contacts")
      .select("*")
      .eq("user_id", context.userId)
      .in("id", ids);
    const list = (contacts ?? []) as any[];
    if (!list.length) throw new Error("Those contacts no longer exist.");

    if (!data.replace) {
      return {
        requires_confirmation: true,
        already_checked: list.length,
        sample: list.slice(0, 5).map((c) => ({
          company_name: c.company_name as string,
          neq: (c.neq ?? null) as string | null,
          checked_at: c.created_at as string,
          verification_status: c.verification_status as string,
        })),
      };
    }

    // Reuse the settings of the batch the contact came from when possible.
    const originJobId = list.find((c) => c.job_id)?.job_id as string | undefined;
    let model = "google/gemini-3.6-flash";
    let targets: Record<string, unknown> = { email: true, phone: true, domain: true };
    let headers: string[] = [];
    if (originJobId) {
      const { data: origin } = await context.supabase
        .from("batch_jobs")
        .select("model,targets,source_headers")
        .eq("id", originJobId)
        .eq("user_id", context.userId)
        .maybeSingle();
      if (origin) {
        model = (origin as any).model ?? model;
        targets = ((origin as any).targets ?? targets) as Record<string, unknown>;
        headers = ((origin as any).source_headers ?? []) as string[];
      }
    }

    const { data: job, error: jobError } = await context.supabase
      .from("batch_jobs")
      .insert({
        user_id: context.userId,
        name: `Re-check · ${list.length} row(s)`,
        file_name: "re-check",
        model,
        targets: targets as never,
        source_headers: headers,
        start_row: 0,
        end_row: list.length,
        total_rows: list.length,
        status: "draft",
      })
      .select("id")
      .single();
    if (jobError) throw new Error(jobError.message);
    const jobId = job.id as string;

    const { error: rowError } = await context.supabase.from("job_rows").insert(
      list.map((c, i) => ({
        job_id: jobId,
        user_id: context.userId,
        row_index: i,
        neq: c.neq ?? null,
        company_name: String(c.company_name ?? "").slice(0, 300),
        postal_code: c.postal_code ?? null,
        city: c.city ?? null,
        source_row: c.source_row ?? {},
      })),
    );
    if (rowError) throw new Error(rowError.message);

    // Old results are dropped so the fresh run replaces them.
    await context.supabase.from("contacts").delete().eq("user_id", context.userId).in("id", ids);

    await context.supabase
      .from("batch_jobs")
      .update({ status: "running", started_at: new Date().toISOString() })
      .eq("id", jobId)
      .eq("user_id", context.userId);
    await context.supabase.from("job_logs").insert({
      job_id: jobId,
      user_id: context.userId,
      message: `Re-check queued for ${list.length} previously checked row(s); old results were replaced.`,
    });
    return { ok: true, job_id: jobId, rows: list.length };
  });

const EXPORT_CONTACT_COLUMNS =
  "id,job_id,neq,company_name,executive_name,title,email,phone,domain,address,city,postal_code,verification_status,confidence,source,email_type,linkedin_url,facebook_url,registry_url,company_status,source_row,created_at,vd_reasons:verification_details->reasons,vd_references:verification_details->references,vd_source_score:verification_details->source_score";

const EXPORT_PAGE_SIZE = 500;

/**
 * Contacts export, one page at a time. The browser calls it repeatedly
 * (offset = next_offset) and assembles the CSV, so exports are no longer cut
 * at the database's 1,000-row response cap and never exceed a serverless
 * response limit. Only the evidence fields the CSV needs are read — not the
 * stored HTML previews.
 */
export const exportContactsPage = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: ContactFilters & { offset?: number }) => input)
  .handler(async ({ data, context }) => {
    const offset = Math.max(0, data.offset ?? 0);
    let query = context.supabase.from("contacts").select(EXPORT_CONTACT_COLUMNS).eq("user_id", context.userId);
    query = applyContactFilters(query, data);
    const { data: rows, error } = await query
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .range(offset, offset + EXPORT_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const list = (rows ?? []) as any[];
    const out: ExportedContact[] = list.map((r) => {
      const details = {
        verification_details: {
          reasons: r.vd_reasons,
          references: r.vd_references,
          source_score: r.vd_source_score,
        },
      };
      const src = (r.source_row && typeof r.source_row === "object" ? r.source_row : {}) as Record<string, unknown>;
      const refs = referencesOf(details);
      const score = sourceScoreOf(details);
      const reasons = Array.isArray(r.vd_reasons) ? (r.vd_reasons as unknown[]).map(String) : [];
      return {
        id: r.id,
        job_id: r.job_id ?? null,
        neq: r.neq ?? null,
        company_name: r.company_name ?? "",
        executive_name: r.executive_name ?? null,
        title: r.title ?? null,
        email: r.email ?? null,
        phone: r.phone ?? null,
        domain: r.domain ?? null,
        address: r.address ?? null,
        verification_status: r.verification_status ?? null,
        confidence: r.confidence ?? null,
        source: r.source ?? null,
        created_at: r.created_at ?? null,
        reasons,
        references: refs.map((ref) => ({ url: ref.url, host: ref.host, score: ref.score })),
        original: Object.fromEntries(
          Object.entries(src).map(([k, v]) => [k, v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)]),
        ),
        cells: [
          r.neq,
          r.company_name,
          employeeBandFromSourceRow(src) ?? "N",
          r.executive_name,
          r.title,
          r.email,
          r.phone,
          r.domain,
          r.address,
          r.city,
          r.postal_code,
          r.verification_status,
          r.confidence,
          r.source,
          r.email_type,
          reasons.join(" | "),
          r.linkedin_url,
          r.facebook_url,
          r.registry_url,
          r.company_status,
          score,
          scoreLabel(score),
          refs[0]?.url ?? "",
          refs.map((ref) => `${ref.url} (${ref.host} — ${ref.score}/100)`).join("\n"),
        ].map((v) => (v == null ? null : typeof v === "number" ? v : String(v))),
      };
    });
    return {
      rows: out,
      next_offset: list.length < EXPORT_PAGE_SIZE ? null : offset + list.length,
    };
  });

/**
 * Reads every row of a query in 1,000-row pages. Supabase returns at most
 * 1,000 rows per request whatever `.limit()` says, which silently truncated
 * the dashboard statistics and exports before.
 */
async function fetchAllRows<T = any>(build: () => any, max = 50_000, pageSize = 1000): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < max; from += pageSize) {
    const { data, error } = await build().range(from, Math.min(from + pageSize, max) - 1);
    if (error) throw new Error(error.message);
    const list = (data ?? []) as T[];
    out.push(...list);
    if (list.length < pageSize) break;
  }
  return out;
}

export const dashboardStats = createServerFn({ method: "GET" })

  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const uid = context.userId;
    const [contacts, verified, jobs, running] = await Promise.all([
      context.supabase.from("contacts").select("id", { count: "exact", head: true }).eq("user_id", uid),
      context.supabase
        .from("contacts")
        .select("id", { count: "exact", head: true })
        .eq("user_id", uid)
        .in("verification_status", ["Verified", "MX Verified"]),
      context.supabase.from("batch_jobs").select("id", { count: "exact", head: true }).eq("user_id", uid),
      context.supabase
        .from("batch_jobs")
        .select("*")
        .eq("user_id", uid)
        .in("status", ["running", "paused"])
        .order("created_at", { ascending: false })
        .limit(5),
    ]);
    return {
      contacts: contacts.count ?? 0,
      verified: verified.count ?? 0,
      jobs: jobs.count ?? 0,
      active: running.data ?? [],
    };
  });


/** Aggregated discovery performance: success rate plus day/week/month volume. */
export const contactStats = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const uid = context.userId;
    const list = await fetchAllRows<any>(() =>
      context.supabase
        .from("contacts")
        .select("verification_status,email,confidence,company_status,created_at")
        .eq("user_id", uid)
        .order("created_at", { ascending: false })
        .order("id", { ascending: true }),
    );
    const now = Date.now();
    const since = (ms: number) => list.filter((r) => now - new Date(r.created_at).getTime() <= ms);
    const dissolvedRe = /dissol|radi|struck|inactive/i;

    const found = list.filter((r) => Boolean(r.email));
    const verified = list.filter((r) =>
      ["Verified", "MX Verified"].includes(r.verification_status),
    );
    const strong = list.filter((r) => (r.confidence ?? 0) >= 4);

    return {
      total: list.length,
      found: found.length,
      notFound: list.length - found.length,
      verified: verified.length,
      strong: strong.length,
      dissolved: list.filter((r) => dissolvedRe.test(String(r.company_status ?? ""))).length,
      active: list.filter((r) => /active|immatricul/i.test(String(r.company_status ?? "")) && !dissolvedRe.test(String(r.company_status ?? ""))).length,
      unknownStatus: list.filter((r) => !r.company_status).length,
      successRate: list.length ? Math.round((found.length / list.length) * 100) : 0,
      verifiedRate: list.length ? Math.round((verified.length / list.length) * 100) : 0,
      day: since(86_400_000).length,
      week: since(7 * 86_400_000).length,
      month: since(30 * 86_400_000).length,
      /** 14-day series for the dashboard charts. */
      daily: (() => {
        const days: { date: string; total: number; found: number; verified: number }[] = [];
        for (let i = 13; i >= 0; i--) {
          const start = new Date(now - i * 86_400_000);
          start.setUTCHours(0, 0, 0, 0);
          const end = start.getTime() + 86_400_000;
          const bucket = list.filter((r) => {
            const t = new Date(r.created_at).getTime();
            return t >= start.getTime() && t < end;
          });
          days.push({
            date: start.toISOString().slice(5, 10),
            total: bucket.length,
            found: bucket.filter((r) => Boolean(r.email)).length,
            verified: bucket.filter((r) => ["Verified", "MX Verified"].includes(r.verification_status)).length,
          });
        }
        return days;
      })(),
      /** Confidence 0-5 histogram. */
      confidence: [0, 1, 2, 3, 4, 5].map((score) => ({
        score: String(score),
        count: list.filter((r) => (r.confidence ?? 0) === score).length,
      })),
      statuses: ["Verified", "MX Verified", "Unverified", "Invalid"].map((label) => ({
        label,
        count: list.filter((r) => r.verification_status === label).length,
      })),
      dayVerified: since(86_400_000).filter((r) => Boolean(r.email)).length,
      weekVerified: since(7 * 86_400_000).filter((r) => Boolean(r.email)).length,
      monthVerified: since(30 * 86_400_000).filter((r) => Boolean(r.email)).length,
    };
  });

type BandBucket = { total: number; found: number; mxVerified: number; highConfidence: number };

const BAND_GROUPS = [
  { key: "O", label: "Code O (0 employees)", codes: ["O"] },
  { key: "A-B", label: "Codes A–B (1–10)", codes: ["A", "B"] },
  { key: "C-E", label: "Codes C–E (11–99)", codes: ["C", "D", "E"] },
  { key: "F-H", label: "Codes F–H (100+)", codes: ["F", "G", "H"] },
  { key: "N", label: "Code N / Unknown", codes: [] as string[] },
] as const;

/** Funnel breakdown by REQ employee-size code. Reporting only — never changes the pipeline. */
function computeBandFunnel(list: any[]) {
  const empty = (): BandBucket => ({ total: 0, found: 0, mxVerified: 0, highConfidence: 0 });
  const buckets = new Map<string, BandBucket>(BAND_GROUPS.map((g) => [g.key, empty()]));
  const codeToGroup = new Map<string, string>();
  for (const g of BAND_GROUPS) for (const c of g.codes) codeToGroup.set(c, g.key);

  for (const r of list) {
    const src = r.source_row && typeof r.source_row === "object" ? (r.source_row as Record<string, unknown>) : {};
    const band = employeeBandFromSourceRow(src);
    const groupKey = (band && codeToGroup.get(band)) || "N";
    const b = buckets.get(groupKey)!;
    b.total += 1;
    if (r.email) b.found += 1;
    if (["Verified", "MX Verified"].includes(String(r.verification_status ?? ""))) b.mxVerified += 1;
    if ((r.confidence ?? 0) >= 4) b.highConfidence += 1;
  }

  const groups = BAND_GROUPS.map((g) => ({ key: g.key, label: g.label, ...buckets.get(g.key)! }));
  const totals = groups.reduce(
    (acc, g) => ({
      total: acc.total + g.total,
      found: acc.found + g.found,
      mxVerified: acc.mxVerified + g.mxVerified,
      highConfidence: acc.highConfidence + g.highConfidence,
    }),
    empty(),
  );
  const o = buckets.get("O")!;
  const others = groups
    .filter((g) => g.key !== "O")
    .reduce(
      (acc, g) => ({
        total: acc.total + g.total,
        found: acc.found + g.found,
        mxVerified: acc.mxVerified + g.mxVerified,
        highConfidence: acc.highConfidence + g.highConfidence,
      }),
      empty(),
    );
  return { groups, totals, oVsOthers: { o, others } };
}

/** Employee-size funnel for the dashboard table. */
export const bandFunnelStats = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const rows = await fetchAllRows<any>(() =>
      context.supabase
        .from("contacts")
        .select("source_row,email,verification_status,confidence")
        .eq("user_id", context.userId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: true }),
    );
    return computeBandFunnel(rows);
  });

/**
 * Everything the Excel snapshot needs in one call: dashboard counts, the
 * employee-size funnel, and every contact found so far as flat rows.
 */
export const dashboardSnapshot = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const uid = context.userId;
    const [list, jobsRes] = await Promise.all([
      // Only the columns the snapshot uses — not the stored HTML evidence.
      fetchAllRows<any>(() =>
        context.supabase
          .from("contacts")
          .select(
            "id,company_name,neq,source_row,executive_name,title,email,phone,domain,address,city,postal_code,verification_status,confidence,company_status,source,created_at",
          )
          .eq("user_id", uid)
          .order("created_at", { ascending: false })
          .order("id", { ascending: true }),
      ),
      context.supabase.from("batch_jobs").select("id", { count: "exact", head: true }).eq("user_id", uid),
    ]);
    const funnel = computeBandFunnel(list);
    const found = list.filter((r) => Boolean(r.email));
    const verified = list.filter((r) => ["Verified", "MX Verified"].includes(String(r.verification_status ?? "")));
    const strong = list.filter((r) => (r.confidence ?? 0) >= 4);

    const contacts = list.map((r) => ({
      company_name: r.company_name ?? "",
      neq: r.neq ?? "",
      employee_code: employeeBandFromSourceRow(
        r.source_row && typeof r.source_row === "object" ? (r.source_row as Record<string, unknown>) : {},
      ) ?? "",
      executive_name: r.executive_name ?? "",
      title: r.title ?? "",
      email: r.email ?? "",
      phone: r.phone ?? "",
      domain: r.domain ?? "",
      address: r.address ?? "",
      city: r.city ?? "",
      postal_code: r.postal_code ?? "",
      verification_status: r.verification_status ?? "",
      confidence: r.confidence ?? 0,
      company_status: r.company_status ?? "",
      source: r.source ?? "",
      found_at: r.created_at ?? "",
    }));

    return {
      generatedAt: new Date().toISOString(),
      totals: {
        contacts: list.length,
        found: found.length,
        verified: verified.length,
        highConfidence: strong.length,
        jobs: jobsRes.count ?? 0,
      },
      funnel,
      contacts,
    };
  });
