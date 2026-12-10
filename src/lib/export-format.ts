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

// Shared company mailboxes (info@, ventes@, comptabilite@...) as opposed to a person's own address.
const ROLE_MAILBOX =
  /^(info|infos|information|contact|contacts|contactez|admin|administration|sales|ventes?|service|services|serviceclient|support|bureau|reception|accueil|hello|bonjour|allo|office|comptabilite|compta|accounting|facturation|billing|invoices?|commandes?|orders?|rh|hr|emplois?|jobs|careers?|carrieres?|recrutement|marketing|communications?|general|inquiry|inquiries|team|equipe|secretariat|webmaster|noreply|no-reply|direction|gestion|clients?|clientele|customer|customers|soumissions?|estimation|estimating|achats?|purchasing|logistique|production|atelier|boutique|magasin|shop|store|reservations?|rdv|admissions?|inscriptions?|membres?|members?|dons?|media|presse|press)$/;

/** True for a shared company mailbox (info@, contact@, ventes@...), false for a person's address. */
export function isRoleMailbox(email: string | null | undefined): boolean {
  if (!email || !email.includes("@")) return false;
  const local = email.split("@")[0]!.toLowerCase();
  if (ROLE_MAILBOX.test(local)) return true;
  const first = local.split(/[._+\-\d]+/).filter(Boolean)[0] ?? "";
  return ROLE_MAILBOX.test(first);
}
