// ============================================================================
// "Your sheet + findings" exports (browser side).
//  - downloadResultsSheet: every company of the batch, its original columns, then
//    what was found (also the companies where nothing was found).
//  - fillOriginalFile: the user picks the uploaded file again and gets it back line
//    for line (repeated lines included) with the same finding columns added.
// Only addresses found published on the web (or given in the file) ever appear:
// nothing here creates an email.
// ============================================================================
import { CONTACT_CSV_HEADERS, csvCell, isRoleMailbox, type ExportedContact } from "@/lib/export-format";
import { fetchAllContacts, fileSlug, saveFile } from "@/lib/downloads";
import { exportJobRowsPage } from "@/lib/jobs.functions";
import type { ColumnMap } from "@/lib/columns";

type Progress = (message: string) => void;

export type ResultsJob = {
  id: string;
  name?: string | null;
  file_name?: string | null;
  source_headers?: unknown;
  targets?: unknown;
};

type SourcedRow = {
  row_index: number;
  neq: string | null;
  company_name: string;
  city: string | null;
  postal_code: string | null;
  status: string;
  error: string | null;
  source_row?: Record<string, unknown> | null;
};

export const FINDING_HEADERS = [
  "Found Status",
  "Found Contact Name",
  "Found Contact Title",
  "Found Email",
  "Found Email Kind",
  "Found Email Verification",
  "Found Email Confidence (0-5)",
  "Found Phone",
  "Found Website",
  "Found Source Trust Score (0-100)",
  "Found Discovery Source",
  "Found Evidence Links",
  "Found Verification Checks",
  "Found Contacts Count",
  "Found Other Contacts",
] as const;

const COL = (name: (typeof CONTACT_CSV_HEADERS)[number]) => CONTACT_CSV_HEADERS.indexOf(name);
const POSTAL = COL("Postal Code");
const TRUST = COL("Source Trust Score");

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

async function fetchRowsWithSource(jobId: string, onProgress?: Progress): Promise<SourcedRow[]> {
  const out: SourcedRow[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const res: { rows: SourcedRow[]; next_offset: number | null } = (await exportJobRowsPage({
      data: { job_id: jobId, offset, with_source: true },
    })) as any;
    out.push(...res.rows);
    offset = res.next_offset;
    onProgress?.(`Collecting companies… ${out.length.toLocaleString()}`);
  }
  return out;
}

/** The finding columns for one company, from the contacts saved for it. */
function findingsFor(status: string | null, error: string | null, list: ExportedContact[]): string[] {
  if (!list.length) {
    const label =
      status === "failed"
        ? `Failed${error ? `: ${error.slice(0, 120)}` : ""}`
        : status === "done"
          ? "Not found"
          : status === null
            ? "Not in this batch"
            : "Not processed yet";
    return [label, ...Array(FINDING_HEADERS.length - 1).fill("")];
  }
  // the company's main contact is the one the batch picked; the others are extra people found there
  const main = list.find((c) => !(c.source ?? "").includes("(Executive leadership)")) ?? list[0]!;
  const others = list.filter((c) => c !== main);
  const withEmail = main.email ? main : list.find((c) => c.email && !isRoleMailbox(c.email)) ?? list.find((c) => c.email);
  const email = withEmail?.email ?? null;
  const phone = main.phone ?? list.find((c) => c.phone)?.phone ?? null;
  const domain = main.domain ?? list.find((c) => c.domain)?.domain ?? null;
  const ev = withEmail ?? main;
  const label = email ? "Found" : phone || domain ? "Partly found (no email)" : "Not found";
  return [
    label,
    main.executive_name ?? "",
    main.title ?? "",
    email ?? "",
    email ? (isRoleMailbox(email) ? "Company mailbox (generic)" : "Person's own address") : "",
    email ? (ev.verification_status ?? "") : "",
    email && ev.confidence != null ? String(ev.confidence) : "",
    phone ?? "",
    domain ?? "",
    String(ev.cells[TRUST] ?? ""),
    ev.source ?? "",
    ev.references.slice(0, 5).map((r) => r.url).join(" | "),
    ev.reasons.join(" | "),
    String(list.length),
    others
      .map(
        (c) =>
          `${c.executive_name ?? "?"}${c.title ? ` (${c.title})` : ""}${c.email ? ` <${c.email}>` : ""}${c.phone ? ` ${c.phone}` : ""}`,
      )
      .join("; "),
  ];
}

function normName(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Same key as companyKey() in sheet-import (kept here so this module stays light). */
function keyOf(neq: string | null, name: string, postal: string | null): string {
  if (neq) return `neq:${neq}`;
  return `name:${normName(name)}|${(postal ?? "").replace(/\s+/g, "").toUpperCase()}`;
}

function groupContacts(contacts: ExportedContact[]): Map<string, ExportedContact[]> {
  const map = new Map<string, ExportedContact[]>();
  for (const c of contacts) {
    const k = keyOf(c.neq, c.company_name, (c.cells[POSTAL] as string | null) ?? null);
    const list = map.get(k) ?? [];
    list.push(c);
    map.set(k, list);
  }
  return map;
}

function headersOf(job: ResultsJob, rows: SourcedRow[]): string[] {
  const stored = Array.isArray(job.source_headers) ? (job.source_headers as unknown[]).map(String) : [];
  const out = [...stored];
  for (const r of rows.slice(0, 200)) {
    for (const k of Object.keys(r.source_row ?? {})) if (!out.includes(k)) out.push(k);
  }
  return out;
}

/** Every company of the batch: original columns + finding columns (CSV). */
export async function downloadResultsSheet(job: ResultsJob, onProgress?: Progress): Promise<{ rows: number; found: number }> {
  const rows = await fetchRowsWithSource(job.id, onProgress);
  const contacts = await fetchAllContacts({ job_id: job.id }, onProgress);
  const grouped = groupContacts(contacts);
  const headers = headersOf(job, rows);
  onProgress?.("Writing the sheet…");
  const lines = [[...headers, ...FINDING_HEADERS].map(csvCell).join(",")];
  let found = 0;
  for (const r of rows) {
    const list = grouped.get(keyOf(r.neq, r.company_name, r.postal_code)) ?? [];
    const f = findingsFor(r.status, r.error, list);
    if (f[0] === "Found") found += 1;
    const src = r.source_row ?? {};
    lines.push([...headers.map((h) => src[h] ?? ""), ...f].map(csvCell).join(","));
  }
  saveFile(["﻿", lines.join("\n")], `${fileSlug(job.name || job.file_name)}_${stamp()}_results.csv`, "text/csv;charset=utf-8;");
  return { rows: rows.length, found };
}

/**
 * The uploaded file again, every line kept in its order (repeated lines of the same
 * company included), with the finding columns added. Lines outside this batch's range
 * say "Not in this batch". Excel in, Excel out; CSV in, CSV out.
 */
export async function fillOriginalFile(
  job: ResultsJob,
  file: File,
  onProgress?: Progress,
): Promise<{ lines: number; matched: number; found: number }> {
  const { readSpreadsheet, lineKey } = await import("@/lib/sheet-import");
  const { detectColumns } = await import("@/lib/columns");
  onProgress?.(`Reading ${file.name}…`);
  const sheet = await readSpreadsheet(file);
  if (!sheet.records.length) throw new Error("No rows found in this file.");
  const stored = (job.targets as Record<string, unknown> | null)?.["columnMap"] as ColumnMap | undefined;
  const map = stored && Object.keys(stored).length ? stored : detectColumns(sheet.headers);
  if (map.company && !sheet.headers.includes(map.company)) {
    throw new Error(`This file has no "${map.company}" column: pick the same file the batch was made from.`);
  }

  const rows = await fetchRowsWithSource(job.id, onProgress);
  const contacts = await fetchAllContacts({ job_id: job.id }, onProgress);
  const grouped = groupContacts(contacts);
  const rowByKey = new Map<string, SourcedRow>();
  for (const r of rows) {
    const k = keyOf(r.neq, r.company_name, r.postal_code);
    if (!rowByKey.has(k)) rowByKey.set(k, r);
  }

  onProgress?.("Writing your file…");
  const out: string[][] = [[...sheet.headers, ...FINDING_HEADERS]];
  let matched = 0;
  let found = 0;
  for (const rec of sheet.records) {
    const k = lineKey(rec, map);
    const row = k ? rowByKey.get(k) : undefined;
    const f = row
      ? findingsFor(row.status, row.error, grouped.get(k!) ?? [])
      : findingsFor(null, null, []);
    if (row) matched += 1;
    if (f[0] === "Found") found += 1;
    out.push([...sheet.headers.map((h) => (rec[h] == null ? "" : String(rec[h]))), ...f]);
  }

  const base = file.name.replace(/\.[^.]+$/, "");
  if (/\.(xlsx|xlsm|xls|ods)$/i.test(file.name)) {
    const XLSX = await import("xlsx");
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(out), (sheet.sheetName || "Results").slice(0, 31));
    XLSX.writeFile(wb, `${base}_with-findings_${stamp()}.xlsx`);
  } else {
    saveFile(["﻿", out.map((l) => l.map(csvCell).join(",")).join("\n")], `${base}_with-findings_${stamp()}.csv`, "text/csv;charset=utf-8;");
  }
  return { lines: sheet.records.length, matched, found };
}
