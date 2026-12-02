// ============================================================================
// Shared export formats (safe to import from both server and browser code).
// ============================================================================

/** Columns of every contacts CSV, after the user's own original file columns. */
export const CONTACT_CSV_HEADERS = [
  "NEQ",
  "Company Name",
  "Employee Code",
  "Executive Name",
  "Title",
  "Email",
  "Phone",
  "Domain",
  "Address",
  "City",
  "Postal Code",
  "Verification Status",
  "Confidence Score",
  "Discovery Source",
  "Email Type",
  "Verification Checks",
  "LinkedIn",
  "Facebook",
  "Registry Record",
  "Company Status",
  "Source Trust Score",
  "Source Trust Rating",
  "Top Source",
  "References (link — domain score)",
] as const;

export function csvCell(value: unknown): string {
  const s = value == null ? "" : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One exported contact, as returned page by page by `exportContactsPage`. */
export type ExportedContact = {
  id: string;
  job_id: string | null;
  neq: string | null;
  company_name: string;
  executive_name: string | null;
  title: string | null;
  email: string | null;
  phone: string | null;
  domain: string | null;
  address: string | null;
  verification_status: string | null;
  confidence: number | null;
  source: string | null;
  created_at: string | null;
  reasons: string[];
  references: { url: string; host: string; score: number }[];
  /** The row of the user's uploaded file this contact came from. */
  original: Record<string, string>;
  /** Values aligned with CONTACT_CSV_HEADERS. */
  cells: (string | number | null)[];
};

/**
 * Builds the CSV text: original uploaded columns first (union across rows, in
 * first-seen order, max 60), then the discovered columns. Returned as an
 * array of lines so very large exports never need one giant string.
 */
export function contactsToCsvLines(rows: ExportedContact[]): string[] {
  const original: string[] = [];
  for (const r of rows) {
    for (const key of Object.keys(r.original ?? {})) {
      if (original.length >= 60) break;
      if (!original.includes(key)) original.push(key);
    }
    if (original.length >= 60) break;
  }
  const lines = [[...original, ...CONTACT_CSV_HEADERS].map(csvCell).join(",")];
  for (const r of rows) {
    const src = r.original ?? {};
    lines.push([...original.map((k) => src[k] ?? ""), ...r.cells].map(csvCell).join(","));
  }
  return lines;
}
