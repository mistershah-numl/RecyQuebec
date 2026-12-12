// Post-processing guard for company websites and emails (pure, client-safe).
// Rules: never save a free-mail provider as a website; drop marketplaces,
// foreign/government/education/media/directory sites; never block a site just
// because its name differs from the REQ legal name (trade names are common);
// cross-row reuse is only rejected when the site resembles neither company.

export const FREE_MAIL =
  /^(gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|aol|icloud|me|mac|videotron|sympatico|bell|globetrotter|cgocable|cogeco|telus|shaw|rogers|videotron\.qc|qc\.aira|proton|protonmail|gmx|mail|zoho|yandex|laposte|orange|free|sfr|wanadoo)\.[a-z.]+$/i;

export const BLOCKED_SITES =
  /(^|\.)(lightinthebox|miniinthebox|aliexpress|alibaba|temu|shein|wish|dhgate|ebay|etsy|walmart|bestbuy|costco|homedepot|rona|canadiantire|amazon|wayfair|overstock|target|newegg|zuoyebang|baidu|qq|163|weibo|taobao|tmall|jd|rakuten|kijiji|craigslist|marketplace|shopify|myshopify|wix|wixsite|wixpress|squarespace|weebly|godaddy|wordpress|blogspot|medium|pinterest|reddit|quora|wikipedia|britannica|ancestry|zonebourse|familysearch|thefreedictionary|youtube|facebook|instagram|linkedin|twitter|x|tiktok|google|bing|yahoo|duckduckgo|yelp|pagesjaunes|yellowpages|canada411|411|indeed|glassdoor|zoominfo|opencorporates|b2bhint|can1business|opengovca|dnb|bbb|cylex|tripadvisor|sentry|cloudflare|lapresse|ledevoir|journaldemontreal|radio-canada|cbc|ctvnews|globalnews)\.[a-z.]+$|(^|\.)(quebec\.ca|gouv\.qc\.ca|gc\.ca|canada\.ca)$|\.(gov|gouv\.fr|cn|ru)$|\.gov\.[a-z.]+$|\.(sc|ny|tx)\.us$/i;

const STOP = new Set([
  "inc", "ltee", "ltd", "limitee", "limitée", "enr", "senc", "s.e.n.c", "corp", "corporation", "compagnie", "cie",
  "les", "le", "la", "des", "du", "de", "d", "et", "and", "the", "quebec", "canada", "groupe",
  "group", "services", "service", "entreprises", "entreprise", "construction", "co",
]);

/** Known Quebec & Canadian higher-ed, colleges, CEGEPs, universities and school service centers */
const QUEBEC_EDU_DOMAINS = new Set([
  "mcgill.ca", "concordia.ca", "umontreal.ca", "uqam.ca", "ulaval.ca", "usherbrooke.ca",
  "hec.ca", "polymtl.ca", "etsmtl.ca", "uqtr.ca", "uqac.ca", "uqar.ca", "uqo.ca", "inrs.ca", "enap.ca", "teluq.ca", "ubishops.ca",
  "dawsoncollege.qc.ca", "vaniercollege.qc.ca", "johnabbott.qc.ca", "marianopolis.edu",
  "collegeahuntsic.qc.ca", "cmaisonneuve.qc.ca", "clg.qc.ca", "cvm.qc.ca", "cegepsherbrooke.qc.ca",
  "cegep-ste-foy.qc.ca", "collegebdeb.qc.ca", "cegepgim.ca", "cegepoutaouais.qc.ca",
  "csdm.qc.ca", "cssdm.gouv.qc.ca", "cssmi.gouv.qc.ca", "csmb.qc.ca", "cssmb.gouv.qc.ca",
]);

/** True when the domain is an educational institution (.edu, college, cegep, university, etc.). */
export function isEducationalDomain(d: string | null | undefined): boolean {
  if (!d) return false;
  const lower = d.toLowerCase().trim();
  if (lower.endsWith(".edu") || lower.includes(".edu.") || lower.endsWith(".edu.ca")) return true;
  if (QUEBEC_EDU_DOMAINS.has(lower)) return true;
  if (
    /(^|\.)(cegep|college|ecole|school|univ|universite|university|academie|academy|css|csdm|polytechnique)[a-z0-9-]*\.(ca|qc\.ca|edu|org)$/i.test(
      lower,
    )
  ) {
    return true;
  }
  return false;
}

/** True when the organization name indicates an educational institution. */
export function isEducationalInstitution(name: string | null | undefined): boolean {
  if (!name) return false;
  const n = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return /\b(universite|university|college|cegep|ecole|school|academie|academy|institut|institute|polytechnique|scolaire|formation|education|campus|faculte)\b/i.test(
    n,
  );
}

/** Extracts a clean host, fixing glued text such as "gmail.comthis". */
export function cleanDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#\s,;]/)[0] ?? "";
  if (s.includes("@")) s = s.split("@")[1] ?? "";
  const m = s.match(
    /^([a-z0-9-]+(?:\.[a-z0-9-]+)*?\.(?:edu\.ca|qc\.ca|ca|com|net|org|edu|info|biz|io|co|fr|us|gov|quebec))(?:[a-z]+)?$/,
  );
  const host = m?.[1] ?? null;
  return host && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

export const isFreeMailDomain = (d: string | null | undefined) => Boolean(d && FREE_MAIL.test(d.toLowerCase().trim()));
export const isBlockedSite = (d: string | null | undefined) => {
  if (!d) return false;
  const lower = d.toLowerCase().trim();
  // Educational domains (.edu, universities, colleges, schools) are NEVER blocked
  if (isEducationalDomain(lower)) return false;
  return BLOCKED_SITES.test(lower);
};

export function nameTokens(name: string): string[] {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t));
}

/**
 * Checks whether an email address directly matches a company name.
 * Small businesses in Quebec frequently communicate using branded mailboxes on
 * free consumer/ISP providers (e.g. gourmandelice30@gmail.com, plomberietremblay@videotron.ca).
 */
export function emailMatchesCompany(email: string, companyName: string): boolean {
  if (!email || !companyName) return false;
  const rawLocal = email.split("@")[0]?.toLowerCase() ?? "";
  const local = rawLocal.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (!local) return false;

  // Clean common role prefixes and numeric suffixes (e.g. gourmandelice30 -> gourmandelice)
  const cleanedLocal = local
    .replace(/^(info|contact|admin|ventes|sales|service|direction|accueil|bureau|reception)[._-]?/, "")
    .replace(/\d+$/, "");

  const toks = nameTokens(companyName);
  if (!toks.length) return false;

  // 1. Direct token match
  for (const t of toks) {
    if (t.length >= 3) {
      if (cleanedLocal.includes(t) || local.includes(t)) return true;
      if (cleanedLocal.length >= 4 && t.includes(cleanedLocal)) return true;
    }
  }

  // 2. Combined company tokens (e.g. company "Boulangerie Gourmande" -> "boulangeriegourmande")
  const combined = toks.join("");
  // cleanedLocal is "" for contact@ / info@: an empty string is part of every name, so it must not count.
  if (combined.length >= 4 && (local.includes(combined) || (cleanedLocal.length >= 4 && combined.includes(cleanedLocal)))) {
    return true;
  }

  return false;
}

/** True when the site's name shares a word (or the initials) with the company name. */
export function domainResemblesName(domain: string, companyName: string): boolean {
  const base = domain.split(".")[0]!.replace(/-/g, "");
  const toks = nameTokens(companyName);
  if (toks.some((t) => base.includes(t) || (base.length >= 4 && t.includes(base)))) return true;
  const initials = toks.map((t) => t[0]).join("");
  return initials.length >= 2 && base.startsWith(initials);
}

export type GuardInput = { company_name: string; domain: string | null; email: string | null };
export type GuardResult = {
  domain: string | null;
  email: string | null;
  notes: string[];
  freeMail: boolean;
};

/** Applies the per-row rules (no database access). */
export function guardRow(r: GuardInput): GuardResult {
  const notes: string[] = [];
  let domain = cleanDomain(r.domain);
  if (r.domain && !domain) notes.push(`website "${r.domain}" was unreadable — cleared`);
  if (domain && r.domain && domain !== r.domain.trim().toLowerCase().replace(/^www\./, ""))
    notes.push(`website cleaned "${r.domain}" → ${domain}`);
  if (domain && isFreeMailDomain(domain)) {
    notes.push(`${domain} is an email provider, not a company website — cleared`);
    domain = null;
  }
  const isEdu = isEducationalDomain(domain) || isEducationalInstitution(r.company_name);
  if (domain && !isEdu && isBlockedSite(domain)) {
    notes.push(`${domain} is a marketplace/directory/government/foreign site — cleared`);
    domain = null;
  }
  let email = r.email?.trim().toLowerCase() || null;
  if (email) {
    const at = email.split("@");
    const ed = cleanDomain(at[1]) || at[1]?.trim().toLowerCase() || null;
    if (!at[0] || !ed) {
      notes.push(`email "${r.email}" was malformed — cleared`);
      email = null;
    } else {
      email = `${at[0]}@${ed}`;
      const emailIsEdu = isEducationalDomain(ed) || isEducationalInstitution(r.company_name);
      if (!isFreeMailDomain(ed) && !emailIsEdu && isBlockedSite(ed)) {
        notes.push(`email ${email} belongs to an unrelated platform — cleared`);
        email = null;
      }
    }
  }
  const freeMail = Boolean(email && isFreeMailDomain(email.split("@")[1]));
  return { domain, email, notes, freeMail };
}

/**
 * The name part of a domain without its country ending: wartsila.com -> wartsila,
 * shop.acme.co.uk -> acme, metal-action.qc.ca -> metal-action.
 */
export function brandLabel(domain: string | null | undefined): string {
  const parts = (domain ?? "").toLowerCase().trim().replace(/^www\./, "").split(".").filter(Boolean);
  if (parts.length < 2) return parts[0] ?? "";
  const tail2 = parts.slice(-2).join(".");
  const secondLevel = /^(co|com|org|net|ac|gov|gouv|qc|on|bc|ab|mb|sk|ns|nb|nl|pe)\.[a-z]{2}$/.test(tail2);
  return (secondLevel && parts.length >= 3 ? parts[parts.length - 3] : parts[parts.length - 2]) ?? "";
}

/**
 * The same company name on another country's ending: acme.ca and acme.de, or
 * wartsila.com and wartsila.fi. Many companies use their main (head office) domain
 * from anywhere, so such an address counts as the company's own. Short or plain-word
 * names (delta, metal) are left out: two different firms often share them.
 */
export function sameBrandDomain(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = brandLabel(a);
  const y = brandLabel(b);
  if (!x || x !== y || x.length < 6) return false;
  if (isFreeMailDomain(a) || isFreeMailDomain(b)) return false;
  return !GENERIC_BRAND_WORDS.has(x.replace(/-/g, ""));
}

const GENERIC_BRAND_WORDS = new Set([
  "metal", "metals", "metaux", "service", "services", "groupe", "group", "canada", "quebec", "montreal",
  "construction", "industries", "industrie", "solutions", "systems", "systemes", "technologies", "imprimerie",
  "printing", "transport", "consulting", "conseil", "design", "studio", "global", "international", "national",
  "general", "products", "produits", "distribution", "boutique", "garage", "atelier", "cuisine", "auto",
]);

/**
 * Numbered companies with nothing else in the name: "9123-4567 Québec inc.",
 * "3588718 Canada inc.". "EMPRESS DIV. DE 3588718 CANADA" has a real name and is not one.
 */
export function isNumberedCompanyName(name: string | null | undefined): boolean {
  const words = (name ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !/^(inc|ltee|ltd|limitee|limited|corp|corporation|cie|compagnie|enr|senc|sencrl|les|la|le|the)$/.test(w));
  if (!words.length) return false;
  const digits = words.filter((w) => /^\d+$/.test(w)).join("").length;
  return digits >= 6 && words.every((w) => /^\d+$/.test(w) || w === "quebec" || w === "canada");
}

/**
 * Websites of chains and franchise networks. A local franchise or branch listed on
 * Google Maps often points to the head office site, which is not this company's own.
 */
const CHAIN_BRANDS = new Set([
  // restaurants & cafés
  "subway", "timhortons", "mcdonalds", "starbucks", "pizzahut", "dominos", "aw", "burgerking", "wendys",
  "kfc", "sthubert", "benny", "bennyetco", "lacage", "boston", "valentine", "ashtonquebec", "chezcora",
  "cora", "lafromagerie", "pizzapizza", "littlecaesars", "dairyqueen", "tacobell", "secondcup", "presse-cafe",
  "vanhoutte", "baton-rouge", "scores", "mikes", "eggspectation", "sushishop", "thai-express", "manchu-wok",
  // pharmacies, groceries, convenience
  "jeancoutu", "uniprix", "familiprix", "pharmaprix", "shoppersdrugmart", "proxim", "brunet", "iga", "metro",
  "provigo", "maxi", "superc", "loblaws", "sobeys", "couche-tard", "couchetard", "circlek", "bonisoir",
  "voisin", "petro-canada", "petrocanada", "shell", "esso", "ultramar", "irving", "harnois", "sonic",
  // hardware & retail
  "homehardware", "bmr", "canac", "patrickmorin", "reno-depot", "renodepot", "lowes", "dollarama",
  "simons", "sail", "sportsexperts", "bureauengros", "staples", "lacordee", "ikea", "leon", "brault-martineau",
  "braultetmartineau", "tanguay", "linen-chest", "structube", "bouclair",
  // real estate, insurance, banks, services
  "remax", "remax-quebec", "royallepage", "sutton", "viacapitale", "kw", "kellerwilliams", "proprio-direct",
  "desjardins", "rbc", "bnc", "td", "scotiabank", "bmo", "cibc", "banquelaurentienne", "intact",
  "lacapitale", "ssq", "beneva", "laurentides", "canadapost", "postescanada", "purolator", "ups", "fedex",
  "hrblock", "jacksonhewitt", "midas", "speedy", "monsieurmuffler", "uniroyal", "kalitire", "point-s",
  "mrlube", "jiffylube", "valvoline", "goodlife", "energiecardio", "orangetheory", "firstchoice",
  // hotels
  "marriott", "hilton", "ihg", "choicehotels", "bestwestern", "wyndhamhotels", "hyatt", "accor",
]);

/** True when the site belongs to a known chain and the company's own name does not carry that brand. */
export function isChainSiteForOther(domain: string | null | undefined, names: string[]): boolean {
  const label = brandLabel(domain);
  if (!label || !CHAIN_BRANDS.has(label)) return false;
  return !names.some((n) => n && domainResemblesName(label, n));
}

/**
 * Cross-row rule: a website already saved for another company is kept when
 * either company's name resembles it, or both share a phone (same owner /
 * franchise). Otherwise it is generic noise and dropped.
 */
export function sharedDomainAllowed(
  domain: string,
  thisName: string,
  others: { company_name: string; phone: string | null }[],
  thisPhone: string | null,
): boolean {
  if (domainResemblesName(domain, thisName)) return true;
  const digits = (p: string | null) => (p ?? "").replace(/\D/g, "").slice(-10);
  return others.some(
    (o) => domainResemblesName(domain, o.company_name) || (thisPhone && digits(o.phone) === digits(thisPhone)),
  );
}
