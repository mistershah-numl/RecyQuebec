// ============================================================================
// Browser-side downloads: contacts CSV and full batch logs TXT.
// ----------------------------------------------------------------------------
// The server hands data over in small pages (see exportContactsPage,
// exportJobRowsPage, exportJobLogsPage); the file is assembled here. That way
// a batch of any size downloads completely — nothing is cut at the database's
// 1,000-row response cap or a serverless response-size limit.
// ============================================================================
import { getEvidenceRubric } from "@/lib/domain-authority";
import { contactsToCsvLines, type ExportedContact } from "@/lib/export-format";
import { exportContactsPage, exportJobLogsPage, exportJobRowsPage } from "@/lib/jobs.functions";
import { cleanCompanyName } from "@/lib/req";

export type ContactExportFilters = {
  search?: string;
  status?: string;
  min_score?: number;
  job_id?: string;
};

type Progress = (message: string) => void;

type JobLike = {
  id: string;
  name?: string | null;
  file_name?: string | null;
  model?: string | null;
  status?: string | null;
  total_rows?: number | null;
  processed_rows?: number | null;
  valid_emails?: number | null;
  invalid_count?: number | null;
  start_row?: number | null;
  end_row?: number | null;
  created_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  paused_reason?: string | null;
  error?: string | null;
  targets?: unknown;
};

type LogLine = { id: number; created_at: string; level: string; message: string };
type JobRowLine = {
  row_index: number;
  neq: string | null;
  company_name: string;
  city: string | null;
  postal_code: string | null;
  status: string;
  attempts: number;
  error: string | null;
  claimed_at: string | null;
  processed_at: string | null;
};

/** Saves text parts as a file through a temporary link. */
export function saveFile(parts: BlobPart[], filename: string, type: string) {
  const blob = new Blob(parts, { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** File-system safe version of a batch name. */
export function fileSlug(value: string | null | undefined, fallback = "batch"): string {
  const slug = String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
  return slug || fallback;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function fmt(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Every contact matching the filters (deduplicated across pages). */
export async function fetchAllContacts(filters: ContactExportFilters, onProgress?: Progress): Promise<ExportedContact[]> {
  const out: ExportedContact[] = [];
  const seen = new Set<string>();
  let offset: number | null = 0;
  while (offset !== null) {
    const res: { rows: ExportedContact[]; next_offset: number | null } = await exportContactsPage({
      data: { ...filters, offset },
    });
    for (const r of res.rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
    offset = res.next_offset;
    onProgress?.(`Collecting contacts… ${out.length.toLocaleString()}`);
  }
  return out;
}

/** Downloads contacts as CSV. Returns how many contacts were written (0 = nothing saved). */
export async function downloadContactsCsv(
  filters: ContactExportFilters,
  filename: string,
  onProgress?: Progress,
): Promise<number> {
  const rows = await fetchAllContacts(filters, onProgress);
  if (!rows.length) return 0;
  // BOM so Excel opens French accents correctly.
  saveFile(["﻿", contactsToCsvLines(rows).join("\n")], filename, "text/csv;charset=utf-8;");
  return rows.length;
}

async function fetchAllJobRows(jobId: string, onProgress?: Progress): Promise<JobRowLine[]> {
  const out: JobRowLine[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const res: { rows: JobRowLine[]; next_offset: number | null } = await exportJobRowsPage({
      data: { job_id: jobId, offset },
    });
    out.push(...res.rows);
    offset = res.next_offset;
    onProgress?.(`Collecting records… ${out.length.toLocaleString()}`);
  }
  return out;
}

async function fetchAllJobLogs(jobId: string, onProgress?: Progress): Promise<LogLine[]> {
  const out: LogLine[] = [];
  let after: number | null = 0;
  while (after !== null) {
    const res: { logs: LogLine[]; next_after_id: number | null } = await exportJobLogsPage({
      data: { job_id: jobId, after_id: after },
    });
    out.push(...res.logs);
    after = res.next_after_id;
    onProgress?.(`Collecting log lines… ${out.length.toLocaleString()}`);
  }
  return out;
}

const RECORD_PREFIX = /^\[(\d+)\]\s/;

/** Splits "[12] Company · step text" into its row number and step text. */
function splitRecordLog(message: string): { rowNo: number | null; text: string } {
  const m = RECORD_PREFIX.exec(message);
  if (!m) return { rowNo: null, text: message };
  const parts = message.split(" · ");
  return { rowNo: Number(m[1]), text: parts.slice(1).join(" · ") || message };
}

function rankContacts(list: ExportedContact[]): ExportedContact[] {
  return [...list].sort((a, b) => {
    const d = Number(b.confidence ?? 0) - Number(a.confidence ?? 0);
    if (d !== 0) return d;
    if (b.email && !a.email) return 1;
    if (a.email && !b.email) return -1;
    if (b.phone && !a.phone) return 1;
    if (a.phone && !b.phone) return -1;
    return 0;
  });
}

function describeTargets(targets: unknown): string[] {
  if (!targets || typeof targets !== "object") return [];
  const t = targets as Record<string, unknown>;
  const on = (k: string, def = true) => (t[k] === undefined ? def : Boolean(t[k]));
  const mode = t["skipOsint"] ? "AI only" : on("useAiFallback") ? "OSINT first, AI when needed" : "OSINT only";
  const sources = ["registry", "directories", "address", "linkedin", "facebook", "domainGuess", "deepCrawl", "companyStatus", "serper"]
    .filter((k) => on(k))
    .join(", ");
  const lines = [
    `Research mode: ${mode} · AI threshold: ${Number(t["aiFallbackMinScore"] ?? 0)}/5`,
    `If the AI is unavailable: ${({ auto: "system decides", save: "keep the OSINT result", skip: "keep nothing (row fails)" } as Record<string, string>)[String(t["aiUnavailable"] ?? "auto")] ?? "system decides"}`,
    `Targets: email=${on("email")} phone=${on("phone")} domain=${on("domain")}`,
    `OSINT sources: ${sources || "none"}`,
    `Accept company main email (published info@/contact@): ${on("allowGenericEmail")}`,
    `Institutional fallback ("Direction - Company"): ${t["institutionalFallback"] === true}`,
    `Contacts per company: ${Number(t["contactsPerCompany"] ?? 10) <= 1 ? "single (main contact only)" : `up to ${Number(t["contactsPerCompany"] ?? 10)}`}`,
    `Ignore foreign companies: ${on("countryLock")} · Region: ${String(t["region"] ?? "Canada")}`,
  ];
  const extras = [
    t["creditSaver"] === true && "save Serper credits",
    t["chainGuard"] === true && "chain / franchise guard",
    t["preferMainMailbox"] === true && "prefer main mailbox",
    t["skipNumbered"] === true && "skip numbered companies",
  ].filter(Boolean);
  if (extras.length) lines.push(`Optional checks: ${extras.join(", ")}`);
  if (t["keywords"]) lines.push(`Extra keywords: ${String(t["keywords"])}`);
  const sites = Array.isArray(t["customSites"]) ? (t["customSites"] as unknown[]).map(String) : [];
  if (sites.length) lines.push(`Specific websites: ${sites.join(", ")}`);
  const bands = Array.isArray(t["skippedEmployeeBands"]) ? (t["skippedEmployeeBands"] as unknown[]).map(String) : [];
  if (bands.length) lines.push(`Skipped employee bands: ${bands.join(", ")}`);
  return lines;
}

/**
 * The batch as a human-readable audit file: one block per record with the
 * discovered contact, evidence criteria, sources and every step the worker
 * took — the same information as the batch page, for every record.
 */
export function buildBatchLogText(
  job: JobLike,
  rows: JobRowLine[],
  contacts: ExportedContact[],
  logs: LogLine[],
): string[] {
  const out: string[] = [];
  const rule = "=".repeat(96);
  const thin = "-".repeat(96);

  const byRow = new Map<number, LogLine[]>();
  const batchEvents: LogLine[] = [];
  for (const l of logs) {
    const { rowNo } = splitRecordLog(String(l.message ?? ""));
    if (rowNo === null) batchEvents.push(l);
    else {
      const list = byRow.get(rowNo) ?? [];
      list.push(l);
      byRow.set(rowNo, list);
    }
  }
  const byCompany = new Map<string, ExportedContact[]>();
  for (const c of contacts) {
    const list = byCompany.get(c.company_name) ?? [];
    list.push(c);
    byCompany.set(c.company_name, list);
  }
  const usedCompanies = new Set<string>();

  out.push(rule);
  out.push("RECYC Contact OSINT — Batch execution log");
  out.push(rule);
  out.push(`Batch:            ${job.name ?? "—"}`);
  out.push(`Batch ID:         ${job.id}`);
  out.push(`File:             ${job.file_name || "—"}  (rows ${job.start_row ?? 0}–${job.end_row ?? 0})`);
  out.push(`AI model:         ${job.model ?? "—"}`);
  out.push(
    `Status:           ${job.status ?? "—"}${job.paused_reason ? ` (${job.paused_reason})` : ""}${job.error ? ` · ${job.error}` : ""}`,
  );
  out.push(
    `Progress:         ${job.processed_rows ?? 0} / ${job.total_rows ?? rows.length} processed · ${job.valid_emails ?? 0} verified emails · ${job.invalid_count ?? 0} failed`,
  );
  out.push(`Created:          ${fmt(job.created_at)}`);
  out.push(`Started:          ${fmt(job.started_at)}`);
  out.push(`Completed:        ${fmt(job.completed_at)}`);
  out.push(`Exported:         ${fmt(new Date().toISOString())}`);
  out.push(`Records in file:  ${rows.length} · contacts saved: ${contacts.length} · log lines: ${logs.length}`);
  for (const line of describeTargets(job.targets)) out.push(`  ${line}`);
  out.push("");

  if (batchEvents.length) {
    out.push(rule);
    out.push(`BATCH EVENTS (${batchEvents.length})`);
    out.push(rule);
    for (const l of batchEvents) out.push(`${fmt(l.created_at)}  [${l.level}]  ${l.message}`);
    out.push("");
  }

  out.push(rule);
  out.push(`PER-RECORD ACTIVITY & EXTRACTED EVIDENCE (${rows.length} records)`);
  out.push(rule);

  for (const row of rows) {
    const rowNo = row.row_index + 1;
    const steps = byRow.get(rowNo) ?? [];
    const ranked = rankContacts(byCompany.get(row.company_name) ?? []);
    usedCompanies.add(row.company_name);
    const contact = ranked[0] ?? null;
    const extras = ranked.slice(1);
    const savedStep = [...steps].reverse().find((s) => splitRecordLog(s.message).text.startsWith("Saved"));
    const scoreFromLog = savedStep ? /score (\d)\/5/.exec(savedStep.message)?.[1] : undefined;
    const score = contact ? Number(contact.confidence ?? 0) : scoreFromLog ? Number(scoreFromLog) : 0;
    const rubric = getEvidenceRubric(score, Boolean(contact?.phone || contact?.address));

    out.push("");
    out.push(thin);
    out.push(`[${rowNo}] ${cleanCompanyName(row.company_name)}`);
    out.push(thin);
    out.push(
      `Legal name: ${row.company_name}${row.neq ? ` · NEQ ${row.neq}` : ""}${row.city ? ` · ${row.city}` : ""}${row.postal_code ? ` ${row.postal_code}` : ""}`,
    );
    out.push(
      `Queue: ${row.status} · attempts ${row.attempts}${row.processed_at ? ` · finished ${fmt(row.processed_at)}` : ""}${row.error ? ` · last error: ${row.error}` : ""}`,
    );
    out.push(
      `Outcome: ${savedStep ? splitRecordLog(savedStep.message).text : row.status === "failed" ? "failed" : row.status === "done" ? "saved" : "not finished yet"}`,
    );
    out.push(`Score: ${score}/5 · ${rubric.label}`);
    out.push(`  Executive: ${contact?.executive_name || "—"}${contact?.title ? ` (${contact.title})` : ""}`);
    out.push(`  Email:     ${contact?.email || "No email discovered"}`);
    out.push(`  Phone:     ${contact?.phone || "—"}`);
    out.push(`  Domain:    ${contact?.domain || "—"}`);
    if (contact?.address) out.push(`  Address:   ${contact.address}`);
    if (contact?.verification_status) out.push(`  Status:    ${contact.verification_status}`);
    if (contact?.source) out.push(`  Source:    ${contact.source}`);
    out.push(`  Evidence Criteria: ${rubric.criteria}`);
    out.push(`  Action: ${rubric.action}`);
    if (contact?.reasons.length) {
      out.push("  Verification checks:");
      for (const r of contact.reasons) out.push(`    - ${r}`);
    }

    if (extras.length) {
      out.push(`Additional leadership executives (${extras.length}):`);
      for (const x of extras) {
        out.push(
          `  - ${x.executive_name || "—"}${x.title ? ` (${x.title})` : ""} · ${x.email || "no email"} · ${x.phone || "no phone"} · ${x.verification_status || "Unverified"} · score ${x.confidence ?? 0}/5`,
        );
      }
    }

    const sources: string[] = [];
    const seen = new Set<string>();
    for (const s of steps) {
      const text = String(s.message ?? "");
      if (!text.includes("[RAW SOURCE]") && !text.includes("[RAW EXECUTION]")) continue;
      const url = /(https?:\/\/[^\s|]+)/.exec(text)?.[1];
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const type = /Type:\s*([^|]+)/.exec(text)?.[1]?.trim() ?? /Source:\s*([^|]+)/.exec(text)?.[1]?.trim() ?? "source";
      const points = /Points:\s*([^|(]+)/.exec(text)?.[1]?.trim() ?? "";
      sources.push(`  - ${url} [${type}]${points ? ` · ${points}` : ""}`);
    }
    for (const ref of contact?.references ?? []) {
      if (seen.has(ref.url)) continue;
      seen.add(ref.url);
      sources.push(`  - ${ref.url} [reference · ${ref.host} ${ref.score}/100]`);
    }
    if (sources.length) {
      out.push(`Extracted proof & live sources (${sources.length}):`);
      out.push(...sources);
    }

    out.push(`Step-by-step audit log (${steps.length} entries):`);
    if (!steps.length) out.push("  (no activity logged for this record yet)");
    for (const s of steps) {
      out.push(`  ${fmt(s.created_at)}  [${s.level}]  ${splitRecordLog(s.message).text}`);
    }
  }

  const orphans = contacts.filter((c) => !usedCompanies.has(c.company_name));
  if (orphans.length) {
    out.push("");
    out.push(rule);
    out.push(`OTHER CONTACTS SAVED BY THIS BATCH (${orphans.length})`);
    out.push(rule);
    for (const c of orphans) {
      out.push(
        `- ${c.company_name} · ${c.executive_name || "—"} · ${c.email || "no email"} · ${c.phone || "no phone"} · ${c.verification_status || "Unverified"} · score ${c.confidence ?? 0}/5`,
      );
    }
  }
  out.push("");
  out.push(rule);
  out.push("End of batch log");
  out.push(rule);
  return out;
}

/**
 * Batch downloads.
 *  - "logs":     full audit TXT (records, contacts found, every step)
 *  - "contacts": contacts CSV for this batch
 *  - "both":     both files
 */
export async function downloadBatch(
  job: JobLike,
  what: "logs" | "contacts" | "both",
  onProgress?: Progress,
): Promise<{ contacts: number; records: number; logLines: number }> {
  const base = `${fileSlug(job.name || job.file_name)}_${stamp()}`;
  const contacts = await fetchAllContacts({ job_id: job.id }, onProgress);
  if (what !== "logs" && contacts.length) {
    saveFile(["﻿", contactsToCsvLines(contacts).join("\n")], `${base}_contacts.csv`, "text/csv;charset=utf-8;");
  }
  if (what === "contacts") return { contacts: contacts.length, records: 0, logLines: 0 };

  const rows = await fetchAllJobRows(job.id, onProgress);
  const logs = await fetchAllJobLogs(job.id, onProgress);
  onProgress?.("Writing the log file…");
  const text = buildBatchLogText(job, rows, contacts, logs);
  // Small pause so the browser treats the second file as its own download.
  if (what === "both") await new Promise((r) => setTimeout(r, 600));
  saveFile([text.join("\n")], `${base}_logs.txt`, "text/plain;charset=utf-8;");
  return { contacts: contacts.length, records: rows.length, logLines: logs.length };
}
