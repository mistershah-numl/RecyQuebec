/* eslint-disable no-console */
// ============================================================================
// RECYC OSINT — DEDICATED BATCH RUNNER (supercomputer / server / Colab)
// ============================================================================
// Processes the Supabase job_rows queue OUTSIDE the web app, many rows at the
// same time, next to one or more local copies of the Python OSINT worker.
// Normally started by osint-worker/start.py (see osint-worker/README.md).
//
// Same results as the web app: every row goes through processClaimedRow() from
// src/lib/enrich.server.ts (same enrichment, guards, duplicate checks, contact
// rows and log text). What is different is only HOW it talks to the database:
//   * sliding window of N rows in flight; N per batch is chosen in the web app
//     ("Rows processed at the same time") and applied within seconds;
//   * log lines buffered and inserted in bulk (1 request / ~2 s instead of one
//     per line), each line keeps its exact timestamp;
//   * one bulk heartbeat for all in-flight rows every 20 s;
//   * batch counters refreshed every 15 s, not after every row;
//   * a local least-busy proxy spreads calls over several worker processes;
//   * everything is also written to local log files (logs/...);
//   * SIGTERM / Ctrl-C (or SLURM walltime) drains in-flight rows and returns
//     unfinished ones to the queue without using up a retry attempt;
//   * database protection: when Supabase gets slow or errors, fewer rows are
//     taken at a time (down to none) and it speeds up again once healthy; when
//     the database is almost full (RUNNER_DB_LIMIT_MB) no new rows are taken;
//   * local backup: every contact sent to the database (and whether the
//     database accepted it) goes to backups/records-<day>.jsonl and to one CSV
//     per batch, next to the batch's full log — nothing is lost if Supabase
//     stops answering.
// While this runner is online the web app does not process rows itself.
//
// Build:  npm run build:runner        → osint-worker/batch-runner.mjs
// ============================================================================

import { createClient } from "@supabase/supabase-js";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import {
  MAX_ROW_ATTEMPTS,
  isPermanentDbError,
  loadProviderKeys,
  processClaimedRow,
  resolveParallelRows,
  resolveRowTimeoutSeconds,
  writeWithRetry,
  type RowOutcome,
} from "../src/lib/enrich.server";
import { setWorkerConfig } from "../src/lib/osint.server";
import { MAX_PARALLEL_ROWS, runnerServesUser } from "../src/lib/parallel";
import { cleanCompanyName } from "../src/lib/req";
import { cleanDbText, compactLogLine, isLargeBatch } from "../src/lib/db-text";

const VERSION = "1.1.0";

// ---------------------------------------------------------------- configuration
function envStr(name: string): string | null {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
}
function envInt(name: string, def: number, min: number, max: number): number {
  const raw = envStr(name);
  const n = raw === null ? def : Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const CFG = {
  supabaseUrl: envStr("SUPABASE_URL") ?? envStr("VITE_SUPABASE_URL"),
  serviceKey: envStr("SUPABASE_SERVICE_ROLE_KEY"),
  /** Hardware ceiling of this machine. The per-batch value is chosen in the web app. */
  maxConcurrency: envInt("RUNNER_MAX_CONCURRENCY", 20, 1, 200),
  userId: envStr("RUNNER_USER_ID"),
  /** Alternative to RUNNER_USER_ID: the e-mail address used to sign in to the web app. */
  userEmail: envStr("RUNNER_USER_EMAIL"),
  /** This machine's ngrok address (set by start.py). Users who saved it in Settings are served. */
  publicUrl: envStr("RUNNER_PUBLIC_URL"),
  jobIds: (envStr("RUNNER_JOB_IDS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  workerUrls: (envStr("RUNNER_WORKER_URLS") ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean),
  workerSecret: envStr("RUNNER_WORKER_SECRET") ?? envStr("WORKER_SECRET"),
  proxyPort: envInt("RUNNER_PROXY_PORT", 8100, 0, 65535),
  logDir: path.resolve(envStr("RUNNER_LOG_DIR") ?? "logs"),
  label: envStr("RUNNER_LABEL") ?? "",
  pollMs: envInt("RUNNER_POLL_SECONDS", 5, 2, 60) * 1000,
  drainMs: envInt("RUNNER_DRAIN_SECONDS", 90, 0, 1800) * 1000,
  logFlushMs: envInt("RUNNER_LOG_FLUSH_MS", 2000, 250, 30_000),
  countersMs: envInt("RUNNER_COUNTERS_SECONDS", 15, 5, 300) * 1000,
  idleExitMs: envInt("RUNNER_EXIT_WHEN_IDLE_MINUTES", 0, 0, 7 * 24 * 60) * 60_000,
  heartbeatMs: 20_000,
  /** All runners on the same database together run at most this many rows at once (0 = no shared limit). */
  totalRowsLimit: envInt("RUNNER_TOTAL_ROWS_LIMIT", 120, 0, 5000),
  /** Local backup of records + per-batch logs (kept across runs). */
  backupDir: path.resolve(envStr("RUNNER_BACKUP_DIR") ?? "backups"),
  /** Database size limit in MB (Free plan = 500). New rows stop at 95 %. 0 = no check. */
  dbLimitMb: envInt("RUNNER_DB_LIMIT_MB", 500, 0, 10_000_000),
  /** Median Supabase answer time above which the runner takes fewer rows at a time. */
  dbSlowMs: envInt("RUNNER_DB_SLOW_MS", 3000, 300, 60_000),
  /** A single Supabase request never waits longer than this. */
  dbTimeoutMs: envInt("RUNNER_DB_TIMEOUT_SECONDS", 120, 10, 600) * 1000,
};

const HOST = os.hostname();
const RUNNER_ID = `${HOST}:${process.pid}:${Date.now().toString(36)}`;
const STARTED_AT = new Date().toISOString();

// ---------------------------------------------------------------- local log files
class DailyFile {
  private stream: fs.WriteStream | null = null;
  private day = "";
  constructor(
    private readonly dir: string,
    private readonly prefix: string,
    private readonly ext = ".log",
  ) {
    fs.mkdirSync(dir, { recursive: true });
  }
  write(line: string) {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== this.day || !this.stream) {
      this.stream?.end();
      this.day = d;
      this.stream = fs.createWriteStream(path.join(this.dir, `${this.prefix}-${d}${this.ext}`), { flags: "a" });
    }
    this.stream.write(line + "\n");
  }
  close(): Promise<void> {
    return new Promise((resolve) => (this.stream ? this.stream.end(() => resolve()) : resolve()));
  }
}

const runnerFile = new DailyFile(CFG.logDir, "runner");
const workerTrafficFile = new DailyFile(CFG.logDir, "worker-traffic");
const jobFiles = new Map<string, fs.WriteStream>();
/** backups/batches/<batch name>__<id>.log and .contacts.csv — cumulative across runs. */
const BATCH_BACKUP_DIR = path.join(CFG.backupDir, "batches");
fs.mkdirSync(BATCH_BACKUP_DIR, { recursive: true });
const recordsFile = new DailyFile(CFG.backupDir, "records", ".jsonl");
const jobNames = new Map<string, string>();

function batchFileBase(jobId: string) {
  const name = (jobNames.get(jobId) ?? "batch")
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 60);
  return path.join(BATCH_BACKUP_DIR, `${name}__${jobId.slice(0, 8)}`);
}

function ts() {
  return new Date().toISOString();
}
/** Runner-level event → console + runner log file. */
function say(level: "info" | "warn" | "error" | "success", msg: string) {
  const line = `${ts()} ${level.toUpperCase().padEnd(7)} ${msg}`;
  if (level === "error") console.error(line);
  else console.log(line);
  runnerFile.write(line);
}
/** Per-batch local copy of every line sent to job_logs (complete even if the DB is unreachable). */
function jobFile(jobId: string): fs.WriteStream {
  let s = jobFiles.get(jobId);
  if (!s) {
    s = fs.createWriteStream(`${batchFileBase(jobId)}.log`, { flags: "a" });
    jobFiles.set(jobId, s);
  }
  return s;
}

// ---------------------------------------------------------------- local records backup
const CSV_COLUMNS = [
  "saved_at", "database", "batch_id", "company_name", "neq", "city", "postal_code", "executive_name", "title",
  "email", "phone", "domain", "verification_status", "confidence", "email_type", "address", "linkedin_url",
  "facebook_url", "registry_url", "company_status", "source",
] as const;
function csvCell(v: unknown) {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/**
 * Called for every contacts insert the runner sends: one JSON line (everything)
 * plus one CSV line per batch (the useful columns), with the database answer.
 */
function backupContacts(body: unknown, database: string) {
  let records: Record<string, unknown>[] = [];
  try {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    records = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed as Record<string, unknown>] : [];
  } catch {
    return;
  }
  const saved_at = ts();
  for (const rec of records) {
    recordsFile.write(JSON.stringify({ type: "contact", saved_at, database, record: rec }));
    const jobId = String(rec["job_id"] ?? "unknown");
    const file = `${batchFileBase(jobId)}.contacts.csv`;
    const row: Record<string, unknown> = { ...rec, saved_at, database, batch_id: jobId };
    try {
      if (!fs.existsSync(file)) fs.writeFileSync(file, "﻿" + CSV_COLUMNS.join(",") + "\n");
      fs.appendFileSync(file, CSV_COLUMNS.map((c) => csvCell(row[c])).join(",") + "\n");
    } catch (e) {
      say("warn", `Could not write backup CSV ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// ---------------------------------------------------------------- database health
// Every Supabase answer is measured. When answers get slow or fail, the runner
// takes fewer rows at a time (none when the database is down or full) so the
// database — which also serves sign-in for the web app — is never pushed over.
type DbState = "ok" | "slow" | "down" | "full";
const dbSamples: { ms: number; ok: boolean }[] = [];
let dbConsecutiveFailures = 0;
let dbSpaceFull = false;
const dbHealth = {
  state: "ok" as DbState,
  cap: Number.POSITIVE_INFINITY,
  changedAt: Date.now(),
  medianMs: 0,
  failures: 0,
  usageMb: null as number | null,
  logsMb: null as number | null,
};

function recordDb(ms: number, ok: boolean) {
  dbSamples.push({ ms, ok });
  if (dbSamples.length > 40) dbSamples.shift();
  dbConsecutiveFailures = ok ? 0 : dbConsecutiveFailures + 1;
}

function capText() {
  return Number.isFinite(dbHealth.cap) ? String(dbHealth.cap) : "no limit";
}

/** Runs every 10 s: adjusts how many rows may be in flight because of the database. */
function evaluateDbHealth() {
  const sorted = dbSamples.map((s) => s.ms).sort((a, b) => a - b);
  dbHealth.medianMs = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
  dbHealth.failures = dbSamples.filter((s) => !s.ok).length;
  const next: DbState = dbSpaceFull
    ? "full"
    : dbConsecutiveFailures >= 5
      ? "down"
      : dbHealth.failures >= 6 || (dbSamples.length >= 5 && dbHealth.medianMs >= CFG.dbSlowMs)
        ? "slow"
        : "ok";
  const prev = dbHealth.state;
  const sinceChange = Date.now() - dbHealth.changedAt;
  if (next === "down" || next === "full") {
    if (dbHealth.cap !== 0) {
      dbHealth.cap = 0;
      dbHealth.changedAt = Date.now();
    }
  } else if (next === "slow") {
    if (prev !== "slow" || sinceChange >= 30_000) {
      const base = Number.isFinite(dbHealth.cap) ? dbHealth.cap : Math.max(1, inflight.size);
      dbHealth.cap = Math.max(1, Math.floor(Math.max(1, base) / 2));
      dbHealth.changedAt = Date.now();
    }
  } else if (Number.isFinite(dbHealth.cap) && sinceChange >= 30_000) {
    // Healthy again: speed up step by step.
    dbHealth.cap = dbHealth.cap + Math.max(1, Math.ceil(dbHealth.cap * 0.25));
    if (dbHealth.cap >= CFG.maxConcurrency) dbHealth.cap = Number.POSITIVE_INFINITY;
    dbHealth.changedAt = Date.now();
  }
  dbHealth.state = next;
  if (prev !== next) {
    const why =
      next === "full"
        ? "the database is almost full"
        : next === "down"
          ? `${dbConsecutiveFailures} database requests in a row failed`
          : next === "slow"
            ? `database answers take ${(dbHealth.medianMs / 1000).toFixed(1)}s (median), ${dbHealth.failures} failed of the last ${dbSamples.length}`
            : "database answers are fast again";
    say(
      next === "ok" ? "success" : "warn",
      `Database ${next.toUpperCase()}: ${why} — rows at a time allowed by the database: ${capText()}` +
        (next === "ok" ? " (increasing step by step)" : ". Records keep being saved locally in backups/."),
    );
  }
}

// Time a missing migration object was seen (0 = present). Re-checked every 5 min,
// so applying the migration while the runner runs is picked up without a restart.
const RECHECK_MISSING_MS = 5 * 60_000;
let usageRpcMissing = 0;
let lastUsageWarn = 0;
/** Every 10 min (2 min while full): database size vs RUNNER_DB_LIMIT_MB. */
async function checkDbUsage() {
  if (usageRpcMissing && Date.now() - usageRpcMissing < RECHECK_MISSING_MS) return;
  const { data, error } = await db.rpc("recyc_db_usage", {});
  if (error) {
    if (/recyc_db_usage|PGRST202|42883/i.test(`${error.code} ${error.message}`)) {
      if (!usageRpcMissing) say(
        "warn",
        "Database size check unavailable — apply supabase/migrations/20261202130000_dedicated_batch_runner.sql (checked again every 5 min).",
      );
      usageRpcMissing = Date.now();
    }
    return;
  }
  if (usageRpcMissing) {
    usageRpcMissing = 0;
    say("info", "Database size check is now active (migration found).");
  }
  const u = (Array.isArray(data) ? data[0] : data) as { database_bytes?: number; job_logs_bytes?: number } | null;
  if (!u?.database_bytes) return;
  dbHealth.usageMb = Math.round(u.database_bytes / 1048576);
  dbHealth.logsMb = u.job_logs_bytes ? Math.round(u.job_logs_bytes / 1048576) : null;
  if (!CFG.dbLimitMb) return;
  const pct = dbHealth.usageMb / CFG.dbLimitMb;
  const text = `Database uses ${dbHealth.usageMb} MB of ${CFG.dbLimitMb} MB (${Math.round(pct * 100)} %${dbHealth.logsMb !== null ? `, batch logs ${dbHealth.logsMb} MB` : ""})`;
  if (pct >= 0.95 && !dbSpaceFull) {
    dbSpaceFull = true;
    say("error", `${text} — no new rows are taken so the database does not fill up and lock. ` +
      "Free space (download + delete old batches) or raise RUNNER_DB_LIMIT_MB after upgrading the plan; the runner continues by itself.");
    for (const st of jobs.values())
      if (st.running) queueLog(st.job, `${text}. The runner paused taking new rows until space is freed; finished records are also kept on the runner machine.`, "warn");
  } else if (dbSpaceFull && pct < 0.92) {
    dbSpaceFull = false;
    say("success", `${text} — taking rows again.`);
  } else if (pct >= 0.85 && Date.now() - lastUsageWarn > 3_600_000) {
    lastUsageWarn = Date.now();
    say("warn", `${text} — getting close to the limit.`);
  } else if (Date.now() - lastUsageWarn > 3_600_000) {
    lastUsageWarn = Date.now();
    say("info", text);
  }
}

// ---------------------------------------------------------------- supabase client
if (!CFG.supabaseUrl || !CFG.serviceKey) {
  console.error("Missing SUPABASE_URL and/or SUPABASE_SERVICE_ROLE_KEY (put them in .env — see osint-worker/README.md).");
  process.exit(2);
}
const serviceKey = CFG.serviceKey;
function isNewSupabaseApiKey(value: string) {
  return value.startsWith("sb_publishable_") || value.startsWith("sb_secret_");
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CONNECT_ERRORS = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

/**
 * Every Supabase request goes through here: header handling (same as
 * src/integrations/supabase/client.server.ts), a time limit, health samples,
 * gentle retries on a busy/unreachable database, and the local contacts backup.
 */
async function dbFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  if (isNewSupabaseApiKey(serviceKey) && headers.get("Authorization") === `Bearer ${serviceKey}`) {
    headers.delete("Authorization");
  }
  headers.set("apikey", serviceKey);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const contactsInsert = method === "POST" && /\/rest\/v1\/contacts(\?|$)/.test(url);
  // Reads and PATCH/DELETE are safe to repeat; an insert/RPC only when the
  // connection was never made (otherwise it could be applied twice).
  const idempotent = method === "GET" || method === "HEAD" || method === "PATCH" || method === "DELETE";
  for (let attempt = 0; ; attempt++) {
    const t0 = Date.now();
    const timeout = AbortSignal.timeout(CFG.dbTimeoutMs);
    const signal = init?.signal && typeof AbortSignal.any === "function" ? AbortSignal.any([init.signal, timeout]) : (init?.signal ?? timeout);
    try {
      const res = await fetch(input, { ...init, headers, signal });
      const ok = res.status < 500 && res.status !== 429;
      recordDb(Date.now() - t0, ok);
      if (!ok && attempt < 3 && (res.status === 429 || res.status === 503 || (idempotent && res.status >= 500))) {
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      if (contactsInsert) backupContacts(init?.body, ok && res.status < 300 ? "saved" : `refused (HTTP ${res.status})`);
      return res;
    } catch (err) {
      recordDb(Date.now() - t0, false);
      const code = (err as { cause?: { code?: string } })?.cause?.code ?? "";
      const timedOut = (err as { name?: string })?.name === "TimeoutError";
      if (!timedOut && attempt < 3 && (idempotent || CONNECT_ERRORS.has(code))) {
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      if (contactsInsert) backupContacts(init?.body, `NOT SAVED (${timedOut ? "database timeout" : code || (err instanceof Error ? err.message : "network error")})`);
      throw err;
    }
  }
}

const supabase = createClient(CFG.supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: dbFetch },
});
const db = supabase as never as {
  from: (t: string) => any;
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: any; error: any }>;
};

// ---------------------------------------------------------------- worker pool (local proxy)
type Backend = {
  url: URL;
  active: number;
  total: number;
  errors: number;
  downUntil: number;
  lastMs: number;
  health: Record<string, unknown> | null;
  agent: http.Agent;
};

class WorkerPool {
  readonly backends: Backend[];
  private server: http.Server | null = null;
  baseUrl = "";

  constructor(urls: string[]) {
    this.backends = urls.map((u) => {
      const url = new URL(u);
      const Agent = url.protocol === "https:" ? https.Agent : http.Agent;
      return {
        url,
        active: 0,
        total: 0,
        errors: 0,
        downUntil: 0,
        lastMs: 0,
        health: null,
        agent: new Agent({ keepAlive: true, maxSockets: 64 }),
      };
    });
  }

  /** Least-busy backend that is not marked down (falls back to any). */
  private pick(tried: Set<Backend>): Backend | null {
    const now = Date.now();
    const candidates = this.backends.filter((b) => !tried.has(b));
    if (!candidates.length) return null;
    const up = candidates.filter((b) => b.downUntil <= now);
    const pool = up.length ? up : candidates;
    return pool.reduce((best, b) => (b.active < best.active ? b : best), pool[0]!);
  }

  start(port: number): Promise<string> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => this.forward(req, res, Buffer.concat(chunks), new Set()));
    });
    this.server.keepAliveTimeout = 120_000;
    this.server.headersTimeout = 125_000;
    this.server.requestTimeout = 0;
    return new Promise((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, "127.0.0.1", () => {
        const addr = this.server!.address();
        const p = typeof addr === "object" && addr ? addr.port : port;
        this.baseUrl = `http://127.0.0.1:${p}`;
        resolve(this.baseUrl);
      });
    });
  }

  private forward(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer, tried: Set<Backend>) {
    const b = this.pick(tried);
    if (!b) {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "no OSINT worker process available" }));
      return;
    }
    tried.add(b);
    b.active++;
    b.total++;
    const t0 = Date.now();
    let settled = false;
    const settle = (status: number | string) => {
      if (settled) return;
      settled = true;
      b.active = Math.max(0, b.active - 1);
      b.lastMs = Date.now() - t0;
      workerTrafficFile.write(
        `${ts()} ${req.method} ${req.url} → ${b.url.host} ${status} ${(b.lastMs / 1000).toFixed(1)}s (still active on it: ${b.active})`,
      );
    };
    const lib = b.url.protocol === "https:" ? https : http;
    const upstream = lib.request(
      {
        protocol: b.url.protocol,
        hostname: b.url.hostname,
        port: b.url.port,
        path: `${b.url.pathname.replace(/\/$/, "")}${req.url ?? "/"}`,
        method: req.method,
        headers: { ...req.headers, host: b.url.host, "content-length": String(body.length) },
        agent: b.agent,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
        up.on("end", () => settle(up.statusCode ?? 0));
        up.on("error", () => settle("stream-error"));
      },
    );
    upstream.on("error", (err) => {
      settle(`error: ${err.message}`);
      b.errors++;
      // Connection-level failure before any answer: try another worker process.
      if (!res.headersSent) {
        b.downUntil = Date.now() + 15_000;
        say("warn", `Worker ${b.url.host} unreachable (${err.message}) — sent to another worker process`);
        this.forward(req, res, body, tried);
      } else {
        res.destroy(err);
      }
    });
    // The caller gave up (its own timeout): stop the worker call as well.
    res.on("close", () => {
      if (!res.writableFinished) {
        upstream.destroy();
        settle("caller-closed");
      }
    });
    upstream.end(body);
  }

  async checkHealth() {
    await Promise.all(
      this.backends.map(async (b) => {
        try {
          const r = await fetch(`${b.url.href.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(8000) });
          b.health = r.ok ? ((await r.json()) as Record<string, unknown>) : { ok: false, status: r.status };
          if (r.ok) b.downUntil = 0;
        } catch (e) {
          // A busy Python event loop can delay /health: that is not "down".
          // A refused connection is: the process is not running.
          const code = (e as { cause?: { code?: string } })?.cause?.code;
          if (code === "ECONNREFUSED") b.downUntil = Date.now() + 30_000;
          b.health = { ok: false, error: code ?? (e instanceof Error ? e.message : String(e)) };
        }
      }),
    );
  }

  snapshot() {
    return this.backends.map((b) => ({
      url: b.url.host,
      active: b.active,
      total: b.total,
      errors: b.errors,
      down: b.downUntil > Date.now(),
      last_seconds: Math.round(b.lastMs / 100) / 10,
    }));
  }

  close() {
    this.server?.close();
    for (const b of this.backends) b.agent.destroy();
  }
}

const pool = CFG.workerUrls.length ? new WorkerPool(CFG.workerUrls) : null;

// ---------------------------------------------------------------- buffered job_logs writer
type PendingLog = { job_id: string; user_id: string; message: string; level: string; created_at: string };
const pending: PendingLog[] = [];
let flushing: Promise<void> | null = null;
let logsSent = 0;
const MAX_PENDING = 100_000;
const undeliveredFile = path.join(CFG.backupDir, "undelivered-job-logs.jsonl");

function queueLog(job: { id: string; user_id: string; total_rows?: number | null }, message: string, level = "info") {
  const created_at = ts();
  // Large batches: the database gets a compact copy, the local file below keeps every full line.
  const stored = isLargeBatch(job) ? compactLogLine(message) : message;
  if (stored !== null) pending.push({ job_id: job.id, user_id: job.user_id, message: cleanDbText(stored), level, created_at });
  jobFile(job.id).write(`${created_at} ${level.toUpperCase().padEnd(7)} ${message}\n`);
  if (pending.length >= 400) void flushLogs();
  if (pending.length > MAX_PENDING) {
    // Database unreachable for a long time: keep memory bounded, never lose lines.
    const spill = pending.splice(0, pending.length - MAX_PENDING);
    fs.appendFileSync(undeliveredFile, spill.map((l) => JSON.stringify(l)).join("\n") + "\n");
    say("warn", `Database not accepting logs — ${spill.length} line(s) written to ${undeliveredFile}`);
  }
}

function flushLogs(): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    while (pending.length) {
      const chunk = pending.slice(0, 500);
      const { error } = await writeWithRetry(() => db.from("job_logs").insert(chunk), 4);
      if (error) {
        if (isPermanentDbError(error)) {
          // e.g. the batch was deleted meanwhile: keep the lines locally, move on.
          pending.splice(0, chunk.length);
          fs.appendFileSync(undeliveredFile, chunk.map((l) => JSON.stringify(l)).join("\n") + "\n");
          say("warn", `job_logs refused ${chunk.length} line(s) (${error.message ?? error.code}); kept in ${undeliveredFile}`);
          continue;
        }
        say("warn", `job_logs insert failed (${error.message ?? String(error)}); ${pending.length} line(s) kept for the next try`);
        break;
      }
      pending.splice(0, chunk.length);
      logsSent += chunk.length;
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

// ---------------------------------------------------------------- batch state
type JobState = {
  job: any;
  running: boolean;
  blocked: boolean;
  settings: any;
  keys: Record<string, string | null>;
  rowTimeoutSeconds: number;
  parallel: number;
  active: number;
  idleUntil: number;
  lastRecovery: number;
  lastCounters: number;
  dirty: boolean;
  done: number;
  failed: number;
};
type InFlight = { row: any; st: JobState; startedAt: number };

const jobs = new Map<string, JobState>();
const inflight = new Map<string, InFlight>();
const settingsCache = new Map<string, { at: number; settings: any; keys: Record<string, string | null> }>();
const stats = { done: 0, failed: 0, requeued: 0, valid: 0 };
let stopping = false;
let lastBusyAt = Date.now();
let runnerTableMissing = 0;
let workerUrlWarned = false;
const skippedUsers = new Set<string>();

async function userContext(userId: string) {
  const cached = settingsCache.get(userId);
  if (cached && Date.now() - cached.at < 60_000) return cached;
  const { data: settings } = await db.from("user_settings").select("*").eq("user_id", userId).maybeSingle();
  const keys = await loadProviderKeys(db, userId, settings);
  const entry = { at: Date.now(), settings, keys };
  settingsCache.set(userId, entry);
  applyWorkerConfig(settings);
  return entry;
}

function applyWorkerConfig(settings: any) {
  const savedSecret = (settings as { osint_worker_secret?: string | null } | null)?.osint_worker_secret ?? null;
  if (pool) {
    setWorkerConfig({ url: pool.baseUrl, secret: CFG.workerSecret ?? savedSecret });
    return;
  }
  // No local workers: use the worker URL saved in Settings (e.g. a Colab/ngrok URL).
  const url = (settings as { osint_worker_url?: string | null } | null)?.osint_worker_url ?? null;
  if (!url && !workerUrlWarned) {
    workerUrlWarned = true;
    say("warn", "No local worker processes and no worker URL in Settings — rows run without the Python OSINT worker.");
  }
  setWorkerConfig({ url, secret: CFG.workerSecret ?? savedSecret });
}

async function refreshJobs() {
  let q = db.from("batch_jobs").select("*").eq("status", "running").order("started_at", { ascending: true }).limit(50);
  if (CFG.userId) q = q.eq("user_id", CFG.userId);
  if (CFG.jobIds.length) q = q.in("id", CFG.jobIds);
  const { data, error } = await q;
  if (error) {
    say("warn", `Could not read running batches: ${error.message}`);
    return;
  }
  const seen = new Set<string>();
  for (const job of data ?? []) {
    const ctx = await userContext(job.user_id);
    const theirUrl = (ctx.settings as { osint_worker_url?: string | null } | null)?.osint_worker_url ?? null;
    if (!runnerServesUser({ user_id: CFG.userId, meta: { public_url: CFG.publicUrl } }, job.user_id, theirUrl)) {
      // This user saved their own worker URL in Settings: their batches stay with their worker.
      if (!skippedUsers.has(job.user_id)) {
        skippedUsers.add(job.user_id);
        say("info", `Batch "${job.name}" skipped: its owner uses their own worker (${theirUrl})`);
      }
      continue;
    }
    seen.add(job.id);
    jobNames.set(job.id, String(job.name ?? "batch"));
    const parallel = Math.min(CFG.maxConcurrency, resolveParallelRows(job, ctx.settings, MAX_PARALLEL_ROWS));
    let st = jobs.get(job.id);
    if (!st) {
      st = {
        job,
        running: true,
        blocked: false,
        settings: ctx.settings,
        keys: ctx.keys,
        rowTimeoutSeconds: resolveRowTimeoutSeconds(ctx.settings),
        parallel,
        active: 0,
        idleUntil: 0,
        lastRecovery: 0,
        lastCounters: 0,
        dirty: false,
        done: 0,
        failed: 0,
      };
      jobs.set(job.id, st);
      say("info", `Batch picked up: "${job.name}" (${job.id}) · ${parallel} row(s) at the same time`);
      queueLog(job, `Dedicated runner ${CFG.label || HOST} picked up this batch · ${parallel} row(s) at the same time`);
    } else {
      if (st.parallel !== parallel) {
        say("info", `Batch "${job.name}": rows at the same time ${st.parallel} → ${parallel}`);
        queueLog(job, `Runner now processes ${parallel} row(s) at the same time`);
      }
      Object.assign(st, {
        job,
        running: true,
        blocked: false,
        settings: ctx.settings,
        keys: ctx.keys,
        rowTimeoutSeconds: resolveRowTimeoutSeconds(ctx.settings),
        parallel,
      });
    }
  }
  for (const [id, st] of jobs) {
    if (!seen.has(id) && st.running) {
      st.running = false;
      say("info", `Batch "${st.job.name}" is no longer running (paused / stopped / completed) — no new rows claimed`);
    }
    if (!st.running && st.active === 0) {
      if (st.dirty) await refreshCounters(st, false);
      jobs.delete(id);
      jobFiles.get(id)?.end();
      jobFiles.delete(id);
    }
  }
}

// ---------------------------------------------------------------- scheduling
let scheduling = false;
let rescheduleRequested = false;

async function schedule() {
  if (scheduling) {
    rescheduleRequested = true;
    return;
  }
  scheduling = true;
  try {
    do {
      rescheduleRequested = false;
      for (const st of jobs.values()) {
        if (stopping) return;
        if (!st.running || st.blocked) continue;
        // dbHealth.cap: fewer rows while the database is slow, none while it is down/full.
        // sharedCap(): all runners on this database together stay under RUNNER_TOTAL_ROWS_LIMIT.
        const free = Math.min(CFG.maxConcurrency, dbHealth.cap, sharedCap()) - inflight.size;
        if (free <= 0) break;
        const want = Math.min(st.parallel - st.active, free, 25);
        if (want <= 0 || Date.now() < st.idleUntil) continue;
        const { data: rows, error } = await db.rpc("claim_job_rows", { p_job_id: st.job.id, p_limit: want });
        if (error) {
          say("warn", `Claim failed for "${st.job.name}": ${error.message}`);
          st.idleUntil = Date.now() + 5000;
          continue;
        }
        if (!rows?.length) {
          st.idleUntil = Date.now() + CFG.pollMs;
          // Nothing queued and nothing of ours in flight: finished? (rate-limited check)
          if (st.active === 0 && Date.now() - st.lastCounters >= 10_000) await maybeComplete(st);
          continue;
        }
        for (const row of rows) startRow(st, row);
      }
    } while (rescheduleRequested && !stopping);
  } finally {
    scheduling = false;
  }
}

function rowLabel(row: any) {
  return `[${row.row_index + 1}] ${cleanCompanyName(row.company_name)}`;
}

function startRow(st: JobState, row: any) {
  const entry: InFlight = { row, st, startedAt: Date.now() };
  inflight.set(row.id, entry);
  st.active++;
  lastBusyAt = Date.now();
  say(
    "info",
    `▶ ${rowLabel(row)} · attempt ${row.attempts}/${MAX_ROW_ATTEMPTS} · "${st.job.name}" · in flight ${inflight.size}/${CFG.maxConcurrency}`,
  );
  processClaimedRow(
    {
      db,
      job: st.job,
      keys: st.keys,
      rowTimeoutSeconds: st.rowTimeoutSeconds,
      writeLog: (message, level) => queueLog(st.job, message, level),
      externalHeartbeat: true,
    },
    row,
  )
    .catch((err): RowOutcome => {
      // processClaimedRow handles its own errors; this only guards against bugs.
      say("error", `${rowLabel(row)} crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      return { valid: false, failed: false };
    })
    .then((outcome) => onRowFinished(entry, outcome));
}

function onRowFinished(entry: InFlight, outcome: RowOutcome) {
  const { row, st } = entry;
  if (!inflight.has(row.id)) return; // already returned to the queue by a shutdown
  inflight.delete(row.id);
  st.active = Math.max(0, st.active - 1);
  st.dirty = true;
  lastBusyAt = Date.now();
  const secs = ((Date.now() - entry.startedAt) / 1000).toFixed(1);
  recordsFile.write(
    JSON.stringify({
      type: "row",
      finished_at: ts(),
      batch_id: st.job.id,
      row_index: row.row_index,
      company_name: row.company_name,
      neq: row.neq ?? null,
      outcome: outcome.blocked ? `paused (${outcome.blocked})` : outcome.failed ? "failed" : outcome.valid ? "verified email" : "done",
      seconds: Number(secs),
    }),
  );
  if (outcome.blocked) {
    st.blocked = true;
    st.running = false;
    say("error", `■ ${rowLabel(row)} · batch "${st.job.name}" paused (${outcome.blocked}) after ${secs}s`);
  } else if (outcome.failed) {
    stats.failed++;
    st.failed++;
    say("warn", `✖ ${rowLabel(row)} · failed for good after ${secs}s`);
  } else {
    stats.done++;
    st.done++;
    if (outcome.valid) stats.valid++;
    say(outcome.valid ? "success" : "info", `✔ ${rowLabel(row)} · finished in ${secs}s${outcome.valid ? " · verified email" : ""}`);
  }
  void schedule();
}

async function refreshCounters(st: JobState, markComplete: boolean) {
  const jobId = st.job.id;
  const head = { count: "exact", head: true } as const;
  const [remainingRes, finishedRes, validRes, failedRes] = await Promise.all([
    db.from("job_rows").select("id", head).eq("job_id", jobId).in("status", ["queued", "processing"]),
    db.from("job_rows").select("id", head).eq("job_id", jobId).in("status", ["done", "failed"]),
    db.from("contacts").select("id", head).eq("job_id", jobId).in("verification_status", ["Verified", "MX Verified"]),
    db.from("job_rows").select("id", head).eq("job_id", jobId).eq("status", "failed"),
  ]);
  st.lastCounters = Date.now();
  if (remainingRes.error || finishedRes.error) {
    say("warn", `Counter refresh failed for "${st.job.name}": ${(remainingRes.error ?? finishedRes.error).message}`);
    return { completed: false };
  }
  const done = markComplete && (remainingRes.count ?? 0) === 0;
  const { error } = await writeWithRetry(() =>
    db
      .from("batch_jobs")
      .update({
        processed_rows: finishedRes.count ?? 0,
        valid_emails: validRes.count ?? 0,
        invalid_count: failedRes.count ?? 0,
        ...(done ? { status: "completed", completed_at: ts(), lease_until: null } : {}),
      })
      .eq("id", jobId),
  );
  if (error) say("warn", `Counter update failed for "${st.job.name}": ${error.message ?? String(error)}`);
  st.dirty = false;
  return { completed: done && !error };
}

async function maybeComplete(st: JobState) {
  const res = await refreshCounters(st, true);
  if (res.completed) {
    st.running = false;
    queueLog(st.job, "Batch completed.", "success");
    say("success", `Batch completed: "${st.job.name}" (${st.job.id})`);
    await flushLogs();
  }
}

async function recoverStale() {
  for (const st of jobs.values()) {
    if (!st.running || Date.now() - st.lastRecovery < 60_000) continue;
    st.lastRecovery = Date.now();
    const staleBefore = new Date(Date.now() - (st.rowTimeoutSeconds + 45) * 1000).toISOString();
    const { data, error } = await db.rpc("recover_stale_job_rows", {
      p_job_id: st.job.id,
      p_stale_before: staleBefore,
      p_max_attempts: MAX_ROW_ATTEMPTS,
    });
    if (error) {
      say("warn", `Recovery check failed for "${st.job.name}": ${error.message}`);
      continue;
    }
    const r = Array.isArray(data) ? data[0] : data;
    if ((r?.requeued ?? 0) > 0 || (r?.failed ?? 0) > 0) {
      const msg = `Recovery check · ${r?.requeued ?? 0} timed-out row(s) re-queued · ${r?.failed ?? 0} reached retry limit`;
      queueLog(st.job, msg, (r?.failed ?? 0) > 0 ? "warn" : "info");
      say("warn", `"${st.job.name}": ${msg}`);
      st.idleUntil = 0;
      st.dirty = true;
    }
  }
}

/** One bulk update keeps every in-flight row alive (instead of one write per row every 15 s). */
async function heartbeatRows() {
  const ids = [...inflight.keys()];
  for (let i = 0; i < ids.length; i += 200) {
    const { error } = await db
      .from("job_rows")
      .update({ heartbeat_at: ts() })
      .in("id", ids.slice(i, i + 200))
      .eq("status", "processing");
    if (error) say("warn", `Row heartbeat failed: ${error.message}`);
  }
}

async function heartbeatRunner(status: "online" | "draining" | "offline") {
  if (runnerTableMissing && Date.now() - runnerTableMissing < RECHECK_MISSING_MS) return;
  const { error } = await db.from("worker_runners").upsert({
    id: RUNNER_ID,
    user_id: CFG.userId,
    hostname: HOST,
    label: CFG.label || null,
    status,
    max_concurrency: CFG.maxConcurrency,
    active_rows: inflight.size,
    rows_done: stats.done,
    rows_failed: stats.failed,
    jobs: [...jobs.values()].map((st) => ({
      job_id: st.job.id,
      name: st.job.name,
      running: st.running,
      parallel: st.parallel,
      active: st.active,
      done: st.done,
      failed: st.failed,
    })),
    backends: pool?.snapshot() ?? [],
    meta: {
      version: VERSION,
      public_url: CFG.publicUrl,
      pid: process.pid,
      node: process.version,
      slurm_job_id: process.env["SLURM_JOB_ID"] ?? null,
      cpus: os.cpus().length,
      load: os.loadavg().map((n) => Math.round(n * 100) / 100),
      free_mem_gb: Math.round((os.freemem() / 1e9) * 10) / 10,
      logs_sent: logsSent,
      logs_pending: pending.length,
      db_state: dbHealth.state,
      db_cap: Number.isFinite(dbHealth.cap) ? dbHealth.cap : null,
      db_median_ms: dbHealth.medianMs,
      db_usage_mb: dbHealth.usageMb,
      db_limit_mb: CFG.dbLimitMb || null,
      backup_dir: CFG.backupDir,
    },
    started_at: STARTED_AT,
    last_seen: ts(),
  });
  if (error) {
    if (/worker_runners|42P01|PGRST205/i.test(`${error.code} ${error.message}`)) {
      const firstTime = !runnerTableMissing;
      runnerTableMissing = Date.now();
      if (firstTime) say(
        "warn",
        "Table worker_runners is missing — run supabase/migrations/20261202130000_dedicated_batch_runner.sql. " +
          "Until then the web app does not know this runner exists and keeps processing rows too.",
      );
    } else {
      say("warn", `Runner heartbeat failed: ${error.message}`);
    }
  } else if (runnerTableMissing) {
    runnerTableMissing = 0;
    say("info", "Table worker_runners found: the web app now shows this runner as online.");
  }
  if (!error && status === "online") await readOtherRunners();
}

// ---------------------------------------------------------------- shared limit across locations
// Several runners (different PCs / locations) write into the same database. Together they
// never run more than RUNNER_TOTAL_ROWS_LIMIT rows at once; each one keeps at least its
// fair share, so nobody is starved.
const others = { runners: 0, active: 0, warnedAt: 0 };

async function readOtherRunners() {
  if (!CFG.totalRowsLimit) return;
  const since = new Date(Date.now() - 75_000).toISOString();
  const { data, error } = await db
    .from("worker_runners")
    .select("id,active_rows")
    .eq("status", "online")
    .gt("last_seen", since)
    .neq("id", RUNNER_ID)
    .limit(200);
  if (error) return; // keep the last known numbers
  others.runners = data?.length ?? 0;
  others.active = (data ?? []).reduce((n, r: any) => n + Number(r.active_rows ?? 0), 0);
}

/** Rows this runner may run at once because of the other runners on the same database. */
function sharedCap(): number {
  if (!CFG.totalRowsLimit || !others.runners) return Number.POSITIVE_INFINITY;
  const fair = Math.max(1, Math.floor(CFG.totalRowsLimit / (others.runners + 1)));
  const cap = Math.max(fair, CFG.totalRowsLimit - others.active);
  if (cap < CFG.maxConcurrency && Date.now() - others.warnedAt > 10 * 60_000) {
    others.warnedAt = Date.now();
    say(
      "info",
      `${others.runners} other runner(s) online with ${others.active} row(s) in progress: this one runs at most ${cap} ` +
        `(all runners together ≤ ${CFG.totalRowsLimit}, RUNNER_TOTAL_ROWS_LIMIT)`,
    );
  }
  return cap;
}

function statusLine() {
  const upMin = (Date.now() - new Date(STARTED_AT).getTime()) / 60_000;
  const rate = upMin > 1 ? Math.round(((stats.done + stats.failed) / upMin) * 60) : 0;
  const perJob = [...jobs.values()]
    .map((st) => `"${st.job.name}" ${st.active}/${st.parallel}${st.running ? "" : " (not running)"}`)
    .join(" · ");
  const workers = pool
    ? " · workers " +
      pool.backends.map((b) => `:${b.url.port || b.url.host}=${b.active}${b.downUntil > Date.now() ? "(down)" : ""}`).join(" ")
    : "";
  say(
    "info",
    `STATUS in flight ${inflight.size}/${CFG.maxConcurrency} · done ${stats.done} · failed ${stats.failed} · ~${rate} rows/h · logs waiting ${pending.length}` +
      ` · database ${dbHealth.state} (${dbHealth.medianMs} ms${Number.isFinite(dbHealth.cap) ? `, max ${dbHealth.cap} rows` : ""}${dbHealth.usageMb !== null ? `, ${dbHealth.usageMb}${CFG.dbLimitMb ? `/${CFG.dbLimitMb}` : ""} MB` : ""})` +
      `${workers}${perJob ? " · " + perJob : " · no running batch"}`,
  );
}

// ---------------------------------------------------------------- lifecycle
const timers: ReturnType<typeof setInterval>[] = [];
function every(ms: number, fn: () => Promise<void> | void) {
  let busy = false;
  timers.push(
    setInterval(async () => {
      if (busy || stopping) return;
      busy = true;
      try {
        await fn();
      } catch (e) {
        say("error", `Periodic task failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        busy = false;
      }
    }, ms),
  );
}

/** Unfinished rows go back to the queue; the interrupted attempt is not counted. */
async function requeueInFlight(reason: string) {
  const left = [...inflight.values()];
  inflight.clear();
  for (const { row, st } of left) {
    const { error } = await writeWithRetry(() =>
      db
        .from("job_rows")
        .update({
          status: "queued",
          claimed_at: null,
          heartbeat_at: null,
          attempts: Math.max(0, Number(row.attempts ?? 1) - 1),
          error: "Runner stopped before this row finished; returned to the queue",
        })
        .eq("id", row.id)
        .eq("status", "processing"),
    );
    stats.requeued++;
    queueLog(
      st.job,
      `${rowLabel(row)} · Runner stopped (${reason}) before this record finished — returned to the queue, attempt not counted`,
      "warn",
    );
    if (error) say("error", `Could not return ${rowLabel(row)} to the queue: ${error.message ?? String(error)} (stale recovery will)`);
  }
  await flushLogs().catch(() => undefined);
}

async function shutdown(reason: string, code = 0) {
  if (stopping) {
    say("warn", "Second stop signal — returning in-flight rows to the queue now.");
    await requeueInFlight(reason);
    process.exit(code);
  }
  stopping = true;
  say("warn", `Stopping (${reason}): no new rows; waiting up to ${CFG.drainMs / 1000}s for ${inflight.size} row(s) in flight.`);
  await heartbeatRunner("draining").catch(() => undefined);
  const deadline = Date.now() + CFG.drainMs;
  let lastBeat = Date.now();
  while (inflight.size && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    if (Date.now() - lastBeat > CFG.heartbeatMs) {
      lastBeat = Date.now();
      await heartbeatRows().catch(() => undefined);
      await flushLogs().catch(() => undefined);
    }
  }
  await requeueInFlight(reason);
  for (const st of jobs.values()) if (st.dirty) await refreshCounters(st, false).catch(() => undefined);
  await flushLogs().catch(() => undefined);
  await heartbeatRunner("offline").catch(() => undefined);
  for (const t of timers) clearInterval(t);
  pool?.close();
  say("info", `Runner stopped · done ${stats.done} · failed ${stats.failed} · returned to queue ${stats.requeued}`);
  for (const s of jobFiles.values()) s.end();
  await Promise.all([runnerFile.close(), workerTrafficFile.close(), recordsFile.close()]);
  process.exit(code);
}

async function userIdForEmail(email: string): Promise<string | null> {
  const want = email.trim().toLowerCase();
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) {
      say("warn", `Could not look up RUNNER_USER_EMAIL: ${error.message}`);
      return null;
    }
    const hit = data.users.find((u) => (u.email ?? "").toLowerCase() === want);
    if (hit) return hit.id;
    if (data.users.length < 200) break;
  }
  return null;
}

async function main() {
  say("info", `RECYC batch runner ${VERSION} · ${RUNNER_ID}${CFG.label ? ` · ${CFG.label}` : ""}`);
  say("info", `This machine allows up to ${CFG.maxConcurrency} row(s) at the same time · logs → ${CFG.logDir}`);
  say("info", `Local backup of every record and batch log → ${CFG.backupDir}`);
  say(
    "info",
    CFG.dbLimitMb
      ? `Database size limit ${CFG.dbLimitMb} MB (RUNNER_DB_LIMIT_MB): new rows stop at 95 %`
      : "Database size check off (RUNNER_DB_LIMIT_MB=0)",
  );
  if (!CFG.userId && CFG.userEmail) {
    CFG.userId = await userIdForEmail(CFG.userEmail);
    if (!CFG.userId) {
      say("error", `RUNNER_USER_EMAIL=${CFG.userEmail}: no web app account with this e-mail address`);
      process.exit(2);
    }
  }
  if (CFG.userId) say("info", `Only batches of user ${CFG.userEmail ?? CFG.userId}`);
  else
    say(
      "info",
      (CFG.publicUrl
        ? `Batches of every user who has no worker URL of their own in Settings, or whose URL is ${CFG.publicUrl}`
        : "Batches of every user") + ". Set RUNNER_USER_EMAIL in .env to serve only your own batches.",
    );
  if (CFG.jobIds.length) say("info", `Only batches ${CFG.jobIds.join(", ")}`);

  const probe = await db.from("batch_jobs").select("id", { count: "exact", head: true }).eq("status", "running");
  if (probe.error) {
    say("error", `Cannot reach Supabase: ${probe.error.message}`);
    process.exit(3);
  }
  say("info", `Supabase reachable · ${probe.count ?? 0} running batch(es)`);

  if (pool) {
    const base = await pool.start(CFG.proxyPort);
    await pool.checkHealth();
    for (const b of pool.backends) {
      const h = b.health as { ok?: boolean; browser_connected?: boolean; max_browser_pages?: number; error?: string } | null;
      say(
        h?.ok ? "info" : "warn",
        `Worker ${b.url.host}: ${h?.ok ? `online · browser ${h.browser_connected ? "ready" : "not started"} · ${h.max_browser_pages ?? "?"} browser page(s)` : `NOT reachable (${h?.error ?? "no answer"})`}`,
      );
    }
    say("info", `Worker pool ${base} → ${pool.backends.length} process(es), least busy first`);
  }

  await checkDbUsage().catch(() => undefined);
  evaluateDbHealth();
  await heartbeatRunner("online");
  await refreshJobs();
  await schedule();

  every(CFG.pollMs, async () => {
    await refreshJobs();
    await schedule();
  });
  every(CFG.logFlushMs, flushLogs);
  every(CFG.heartbeatMs, async () => {
    await heartbeatRows();
    await heartbeatRunner("online");
  });
  every(CFG.countersMs, async () => {
    for (const st of jobs.values()) if (st.dirty && Date.now() - st.lastCounters >= CFG.countersMs) await refreshCounters(st, false);
  });
  every(15_000, recoverStale);
  every(10_000, () => {
    const before = dbHealth.cap;
    evaluateDbHealth();
    if (dbHealth.cap > before) void schedule();
  });
  let lastUsageCheck = Date.now();
  every(60_000, async () => {
    if (Date.now() - lastUsageCheck >= (dbSpaceFull ? 120_000 : 600_000)) {
      lastUsageCheck = Date.now();
      await checkDbUsage();
    }
  });
  every(30_000, async () => {
    if (pool) await pool.checkHealth();
    statusLine();
    if (CFG.idleExitMs && inflight.size === 0 && Date.now() - lastBusyAt > CFG.idleExitMs) {
      void shutdown(`idle for ${CFG.idleExitMs / 60_000} min`);
    }
  });
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("Ctrl-C"));
process.on("SIGHUP", () => void shutdown("SIGHUP"));
// Windows: start.py stops the runner with Ctrl-Break (there is no SIGTERM there).
if (process.platform === "win32") process.on("SIGBREAK", () => void shutdown("stop requested"));
process.on("unhandledRejection", (reason) => {
  say("error", `Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
});
process.on("uncaughtException", (err) => {
  say("error", `Uncaught exception: ${err.stack ?? err.message}`);
  void shutdown("crash", 1);
});

main().catch((e) => {
  say("error", `Runner failed to start: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
