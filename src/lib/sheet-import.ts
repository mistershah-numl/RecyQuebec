// Reads an uploaded CSV / Excel file into rows, whatever its layout: a title or
// disclaimer above the header row (iCRIQ), Windows-1252 text, ";" separators, a cover
// sheet before the data, or one line per product of the same company.
import Papa from "papaparse";
import * as XLSX from "xlsx";

import { detectColumns, headerScore, type ColumnMap } from "./columns";
import { cleanCity, cleanNeq, normaliseEmployeeBand, type ReqRow } from "./req";

export type LoadedSheet = {
  headers: string[];
  records: Record<string, unknown>[];
  /** 0-based line of the header row in the file / sheet. */
  headerRow: number;
  sheetName: string | null;
};

function pickHeaderRow(grid: unknown[][]): number {
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < Math.min(grid.length, 30); i++) {
    const score = headerScore(grid[i] ?? []);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  if (best >= 0) return best;
  // nothing recognised: first line with at least two filled cells
  const i = grid.findIndex((r) => (r ?? []).filter((c) => String(c ?? "").trim()).length >= 2);
  return i >= 0 ? i : 0;
}

function gridToSheet(grid: unknown[][], sheetName: string | null): LoadedSheet {
  const headerRow = pickHeaderRow(grid);
  const raw = (grid[headerRow] ?? []).map((c) => String(c ?? "").replace(/^﻿/, "").trim());
  const seen = new Map<string, number>();
  const headers = raw.map((h, i) => {
    const base = h || `Column ${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
  const records: Record<string, unknown>[] = [];
  for (const line of grid.slice(headerRow + 1)) {
    if (!line || !line.some((c) => String(c ?? "").trim())) continue;
    const rec: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      rec[h] = line[i] ?? "";
    });
    records.push(rec);
  }
  return { headers, records, headerRow, sheetName };
}

function decodeText(buf: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    // Excel "CSV" saved on Windows
    return new TextDecoder("windows-1252").decode(buf);
  }
}

export async function readSpreadsheet(file: File): Promise<LoadedSheet> {
  const buf = await file.arrayBuffer();
  if (/\.(xlsx|xlsm|xls|ods)$/i.test(file.name)) {
    const wb = XLSX.read(buf, { type: "array" });
    let fallback: LoadedSheet | null = null;
    for (const name of wb.SheetNames) {
      const sheet = wb.Sheets[name];
      if (!sheet) continue;
      const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "" });
      if (!grid.length) continue;
      const loaded = gridToSheet(grid, name);
      if (!fallback) fallback = loaded;
      // a cover / notes sheet has no recognisable header row: keep looking
      if (headerScore(grid[loaded.headerRow] ?? []) >= 1 && loaded.records.length) return loaded;
    }
    return fallback ?? { headers: [], records: [], headerRow: 0, sheetName: null };
  }
  const text = decodeText(buf);
  const parsed = Papa.parse<unknown[]>(text, { header: false, skipEmptyLines: "greedy" });
  return gridToSheet(parsed.data ?? [], null);
}

function val(rec: Record<string, unknown>, header: string | undefined): string {
  if (!header) return "";
  const v = rec[header];
  return v == null ? "" : String(v).trim();
}

function companyOf(rec: Record<string, unknown>, map: ColumnMap): string {
  let company = val(rec, map.company);
  if (!company && !map.company) {
    // no company column at all: the first text column, like the upload always did
    const first = Object.values(rec).find(
      (v) => typeof v === "string" && v.trim().length > 1 && !/^[\d.,\s]+$/.test(v.trim()),
    );
    company = first ? String(first).trim() : "";
  }
  return company === "-" ? "" : company;
}

/** The key of one file line, computed exactly like the rows of the batch were (null = no company). */
export function lineKey(rec: Record<string, unknown>, map: ColumnMap): string | null {
  const company = companyOf(rec, map);
  if (!company) return null;
  const neqRaw = val(rec, map.neq);
  return companyKey({ neq: neqRaw ? cleanNeq(neqRaw) : null, company_name: company, postal_code: val(rec, map.postal) || null });
}

/** Same company on several lines (iCRIQ lists one line per product): one row is enough. */
export function companyKey(r: { neq: string | null; company_name: string; postal_code: string | null }): string {
  if (r.neq) return `neq:${r.neq}`;
  const name = r.company_name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `name:${name}|${(r.postal_code ?? "").replace(/\s+/g, "").toUpperCase()}`;
}

/**
 * Turns the loaded records into batch rows using the column map. Rows without a company
 * name are skipped; repeated lines of the same company are merged when `merge` is on.
 */
export function buildRows(
  sheet: LoadedSheet,
  map: ColumnMap,
  merge = true,
): { rows: ReqRow[]; merged: number; skipped: number } {
  const rows: ReqRow[] = [];
  const byKey = new Map<string, number>();
  let merged = 0;
  let skipped = 0;
  sheet.records.forEach((rec, i) => {
    const company = companyOf(rec, map);
    if (!company) {
      skipped += 1;
      return;
    }
    const source: Record<string, string> = {};
    for (const h of sheet.headers) {
      const v = rec[h];
      source[h] = v == null ? "" : String(v).trim().slice(0, 500);
    }
    const neqRaw = val(rec, map.neq);
    const cityRaw = val(rec, map.city);
    const row: ReqRow = {
      row_index: i,
      neq: neqRaw ? cleanNeq(neqRaw) : null,
      company_name: company,
      postal_code: val(rec, map.postal) || null,
      city: cityRaw ? cleanCity(cityRaw) : null,
      employee_band: normaliseEmployeeBand(val(rec, map.employees)),
      source_row: source,
    };
    // repeated lines are always counted; they are only dropped when merging is on
    const key = companyKey(row);
    if (byKey.has(key)) {
      merged += 1;
      if (merge) return;
    } else {
      byKey.set(key, rows.length);
    }
    rows.push(row);
  });
  return { rows, merged, skipped };
}

export { detectColumns };
