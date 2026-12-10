// Which spreadsheet column holds what. Works for the REQ exports, the iCRIQ list and
// most hand-made sheets: known names first, then a few patterns on the header text.
// Client-safe (no Node or browser-only imports), used by the jobs page and the enricher.

export const COLUMN_ROLES = [
  { key: "company", label: "Company name", required: true },
  { key: "neq", label: "NEQ" },
  { key: "city", label: "City" },
  { key: "postal", label: "Postal code" },
  { key: "employees", label: "Employees" },
  { key: "address", label: "Street address" },
  { key: "activity", label: "Activity / sector" },
  { key: "tradeNames", label: "Other names (DBA)" },
  { key: "phone", label: "Phone" },
  { key: "email", label: "Email" },
  { key: "website", label: "Website" },
  { key: "contactName", label: "Contact full name" },
  { key: "contactFirst", label: "Contact first name" },
  { key: "contactLast", label: "Contact last name" },
  { key: "contactTitle", label: "Contact title / role" },
] as const;

export type ColumnRole = (typeof COLUMN_ROLES)[number]["key"];
export type ColumnMap = Partial<Record<ColumnRole, string>>;

/** "Code_Postal " / "CODE POSTAL" / "code-postal" -> "code postal" (accents dropped). */
export function normHeader(raw: string): string {
  return String(raw ?? "")
    .replace(/^﻿/, "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[_\-./]+/g, " ")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Exact names (after normHeader). The REQ ones are the names the upload always knew.
const EXACT: Record<string, ColumnRole> = {};
function exact(role: ColumnRole, names: string[]) {
  for (const n of names) EXACT[normHeader(n)] = role;
}
exact("neq", ["neq", "numero d'entreprise", "numéro d'entreprise", "numero entreprise", "no entreprise"]);
exact("company", [
  "company", "company name", "nom", "nom_principal", "nom principal", "nom de l'entreprise", "entreprise",
  "raison sociale", "principal name", "organisation", "organization", "organization name", "business name",
  "nom entreprise", "nom de l'organisation", "societe", "société", "firm", "compagnie",
]);
exact("postal", ["postal code", "postal", "code postal", "code_postal", "cp", "zip", "zip code", "postcode", "adr_code_post"]);
exact("city", [
  "city", "ville", "municipalite", "municipalité", "adr_domcl_lign2_adr", "domiciliary address line 2", "adr_ville",
  "town", "localite", "localité",
]);
exact("employees", [
  "employee count", "employee count range code", "employees", "nb employes", "nb employés", "nb_empl",
  "nb_employes", "nombre d'employes", "nombre d'employés", "effectif", "effectifs", "tranche effectif",
  "cd_nb_empl", "cd_nb_employe", "code nb employes", "cod_intval_emplo_que", "cod_intval_emploi_que",
  "cod_intval_emplo", "code intervalle emplois", "code intervalle employes", "intervalle emplois quebec",
  "intervalle emplois québec", "québec employee count range code", "quebec employee count range code",
  "nb_empl_total", "number of employees",
]);
exact("address", [
  "address", "adresse", "street", "rue", "adresse_ligne_1", "adresse_1", "adresse 1", "adr_domcl_lign1_adr",
  "adr_domcl", "adresse_domicile", "adresse_etablissement", "domiciliary address line 1", "adr_line1",
  "adr_ligne1", "address line 1",
]);
exact("activity", [
  "desc_act_econ_assuj", "desc_act_econ", "description_activite", "description activité", "activite", "activité",
  "activite_economique", "activité économique", "secteur", "secteur_activite", "industry", "domaine",
  "description of economic activity", "description_scian1", "description scian", "naics description", "sector",
]);
exact("tradeNames", [
  "autres_noms_actifs", "autre_nom_actif", "autre nom", "autres noms", "nom_assuj_lang_etrng", "nom commercial",
  "dba", "trade_name", "trade name", "trade_names", "other active names",
  "name subject to foreign language requirements",
]);
exact("phone", ["phone", "telephone", "téléphone", "tel", "tél", "phone number", "numero de telephone", "adr_no_tele"]);
exact("email", ["email", "e-mail", "courriel", "adresse courriel", "email address", "mail", "contact email"]);
exact("website", ["website", "site web", "site internet", "url", "web", "domain", "domaine web", "site"]);
exact("contactName", [
  "contact", "contact name", "nom du contact", "dirigeant", "executive", "executive name", "responsable",
  "decision maker", "president", "président", "owner", "proprietaire", "propriétaire", "full name", "nom complet",
  "person", "personne ressource",
]);
exact("contactFirst", ["prenom", "prénom", "first name", "firstname", "resp_princ_prenom", "contact first name"]);
exact("contactLast", ["nom de famille", "last name", "lastname", "surname", "resp_princ_nom", "contact last name"]);
exact("contactTitle", ["fonction", "title", "job title", "titre du poste", "poste", "position", "role", "resp_princ_fonction"]);

const PERSON_HINT = /\b(contact|resp|responsable|dirigeant|executive|exec|manager|president|owner|proprietaire|decideur|decision|person|personne)\b/;

/** Pattern guesses for a header no exact name matched. Order matters: first role that fits wins. */
function guess(h: string): ColumnRole | null {
  if (/\bneq\b/.test(h)) return "neq";
  if (/e ?mail|courriel/.test(h)) return "email";
  if (/\b(site|web|url|domaine|domain|internet)\b/.test(h)) return "website";
  if (/\b(prenom|first ?name|given name)\b/.test(h)) return "contactFirst";
  if (/\b(nom de famille|last ?name|surname|family name)\b/.test(h)) return "contactLast";
  if (PERSON_HINT.test(h)) {
    if (/\b(fonction|title|titre|poste|position|role)\b/.test(h)) return "contactTitle";
    if (/\b(nom|name)$/.test(h)) return "contactLast";
    if (/\b(tel|phone|telephone)\b/.test(h)) return "phone";
    return "contactName";
  }
  if (/\b(fonction|job title|position|poste)\b/.test(h)) return "contactTitle";
  if (/\b(tel|tele|phone|telephone)\b/.test(h) && !/\b(fax|corr|2)\b/.test(h)) return "phone";
  if (/code post|postal|\bzip\b/.test(h)) return "postal";
  if (/\b(ville|city|municipalite|town|localite)\b/.test(h)) return "city";
  if (/\b(empl|employes?|employees?|effectifs?|staff|headcount)\b/.test(h) && !/vente|sales|revenue/.test(h)) return "employees";
  if (/^(adr|adresse|address)\b/.test(h) && !/\b(ville|city|code|post|tele|tel|phone|corr|case|reg|2|ligne2|line2|lign2)\b/.test(h))
    return "address";
  if (/\b(scian|naics|activite|activity|secteur|sector|industr)/.test(h) && !/\bcode\b/.test(h)) return "activity";
  if (/\b(autres? noms?|other names?|trade name|dba)\b/.test(h)) return "tradeNames";
  if (
    /\b(company|entreprise|raison sociale|organisation|organization|business|societe|firm|compagnie)\b/.test(h) &&
    !/\b(code|type|forme|form|date|size|taille|id)\b/.test(h)
  )
    return "company";
  return null;
}

/**
 * Picks one column per role from the header row. Exact names win over pattern guesses,
 * and for each role the first matching column (left to right) is used.
 */
export function detectColumns(headers: string[]): ColumnMap {
  const map: ColumnMap = {};
  const clean = headers.map((h) => String(h ?? "").replace(/^﻿/, "").trim()).filter(Boolean);
  for (const h of clean) {
    const role = EXACT[normHeader(h)];
    if (role && !map[role]) map[role] = h;
  }
  const taken = new Set(Object.values(map));
  for (const h of clean) {
    if (taken.has(h)) continue;
    const role = guess(normHeader(h));
    if (role && !map[role]) {
      map[role] = h;
      taken.add(h);
    }
  }
  return map;
}

/** How many header cells look like a known column (used to find the header row). */
export function headerScore(cells: unknown[]): number {
  let n = 0;
  for (const c of cells) {
    const s = String(c ?? "").trim();
    if (!s || s.length > 60 || /^[\d\s.,$%-]+$/.test(s)) continue;
    const h = normHeader(s);
    if (EXACT[h] || guess(h)) n += 1;
  }
  return n;
}

function cell(src: Record<string, unknown>, header: string | undefined): string {
  if (!header) return "";
  const v = src[header];
  if (v == null) return "";
  const s = String(v).trim();
  return s === "-" ? "" : s;
}

const HONORIFIC = /^(m|mme|mlle|mr|mrs|ms|miss|dr|me|pr)\.?$/i;

export type KnownContact = {
  name: string | null;
  title: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
};

/**
 * The contact the uploaded file already gives for this row (iCRIQ: RESP_PRINC_PRENOM +
 * RESP_PRINC_NOM, RESP_PRINC_FONCTION, ADR_NO_TELE). Any of the fields may be null.
 */
export function knownContactFromSourceRow(src: Record<string, unknown>, mapIn?: ColumnMap | null): KnownContact {
  const map = mapIn && Object.keys(mapIn).length ? mapIn : detectColumns(Object.keys(src ?? {}));
  const first = cell(src, map.contactFirst);
  const last = cell(src, map.contactLast);
  let name = cell(src, map.contactName);
  if (!name && (first || last)) name = [first, last].filter(Boolean).join(" ");
  name = name.replace(/\s+/g, " ").trim();
  // a lone honorific or a company-looking value is not a person
  if (HONORIFIC.test(name) || name.length < 3 || /\d/.test(name)) name = "";

  let title = cell(src, map.contactTitle);
  if (HONORIFIC.test(title)) title = "";

  const emailRaw = cell(src, map.email).toLowerCase().replace(/^mailto:/, "");
  const email = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(emailRaw) ? emailRaw : null;

  const phoneRaw = cell(src, map.phone);
  const phone = phoneRaw.replace(/\D/g, "").length >= 10 ? phoneRaw : null;

  const siteRaw = cell(src, map.website).toLowerCase();
  const host = siteRaw.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "").trim();
  const website = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;

  return { name: name || null, title: title || null, email, phone, website };
}

/** A column's value by role, through the map (or detection when no map was stored). */
export function sourceValue(src: Record<string, unknown>, role: ColumnRole, mapIn?: ColumnMap | null): string | null {
  const map = mapIn && Object.keys(mapIn).length ? mapIn : detectColumns(Object.keys(src ?? {}));
  return cell(src, map[role]) || null;
}
