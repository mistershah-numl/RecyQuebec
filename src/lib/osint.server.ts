// ============================================================================
// RECYC OSINT - EXECUTIVE & CORPORATE INTELLIGENCE ENGINE (SERVER RUNTIME)
// ============================================================================
// Core responsibilities:
// 1. Multi-Engine SERP Discovery: Queries Google, DuckDuckGo & Canadian registries
//    with targeted French & English query permutations (site:, contact, direction).
// 2. Hybrid Worker Integration: Handoff to external Playwright/Python worker
//    (running on Google Colab or VPS via ngrok) for JS-rendered & bot-protected sites.
// 3. Executive Contact Mining: Heuristic parsing of Quebec corporate leadership titles
//    (Président, Directeur Général, DG, Fondateur, CEO, Owner, Administrateur).
// 4. Domain & Permutation Synthesis: Generates structured first.last@domain candidate
//    mailboxes from verified executive names.
// 5. Verification & Reverse Cross-Check: Resolves MX DNS records, evaluates platform
//    boilerplate filters, and correlates evidence across Quebec public records.
// ============================================================================

import { EMAIL_IN_TEXT_RE, isPlaceholderEmail, repairEscapedEmail, unescapeForEmails } from "./email-junk";
import { isBlockedSite, isFreeMailDomain, emailMatchesCompany, cleanDomain } from "./domain-guard";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

const SOCIAL_DOMAINS = ["linkedin.com", "facebook.com", "instagram.com", "x.com", "twitter.com"];

const BAD_DOMAINS = [
  "duckduckgo.com",
  "bing.com",
  "google.com",
  "mojeek.com",
  "search.marcia.com",
  ...SOCIAL_DOMAINS,
  "youtube.com",
  "tiktok.com",
  // Directory / review portals — never adopt as a company's official domain
  "yelp.com",
  "yelp.ca",
  "pagesjaunes.ca",
  "yellowpages.ca",
  "canada411.ca",
  "wikipedia.org",
  "registreentreprises.gouv.qc.ca",
  "quebec.ca",
  "opencorporates.com",
  "gouv.qc.ca",
  "indeed.com",
  "glassdoor.com",
  "bloomberg.com",
  "dnb.com",
  "kompass.com",
  "amazon.com",
  "apple.com",
  "yahoo.com",
  "search.yahoo.com",
  "brave.com",
  "ecosia.org",
  "gc.ca",
  "canada.ca",
  "quebec.qc.ca",
  "reddit.com",
  "pinterest.com",
  "kijiji.ca",
  "ebay.com",
  "bizapedia.com",
  "b2bhint.com",
  "quebeccompanies.com",
  "societe.com",
  "manta.com",
  "crunchbase.com",
  "zoominfo.com",
  "cylex-canada.ca",
  "ourbis.ca",
  "rbq.qc.ca",
  "cmeq.qc.ca",
  "veribat.qc.ca",
  "zone-reno.com",
  "zone-renovation.com",
  "construction.qc.ca",
  "entrepri-renov.qc.ca",
  // Restaurant / food delivery portals & third-party ordering systems
  "restaurantguru.com",
  "restomontreal.ca",
  "restoenligne.ca",
  "tastet.ca",
  "ubereats.com",
  "doordash.com",
  "skipthedishes.com",
  "grubhub.com",
  "mealkeyway.com",
  "toasttab.com",
  "chownow.com",
  "clover.com",
  "touchbistro.com",
  "menufy.com",
  "order.online",
  "getbento.com",
  "popmenu.com",
  "allmenus.com",
  "sirved.com",
  "menuism.com",
  "opentable.com",
  "opentable.ca",
  "resy.com",
  // Travel / review portals
  "tripadvisor.com",
  "tripadvisor.ca",
  "foursquare.com",
  "bbb.org",
  "trustpilot.com",
  "goldbook.ca",
  "411.ca",
];

// Executive title patterns for more accurate detection
const EXECUTIVE_TITLE_PATTERNS = [
  // English titles
  "CEO", "CFO", "COO", "CTO", "CMO", "CAO", "CRO",
  "President", "Pres.", "Chairman", "Chairperson",
  "General Manager", "GM", "Managing Director", "MD",
  "Director", "Vice President", "VP", "Executive Director",
  "Owner", "Proprietor", "Founder", "Co-Founder",
  "Principal", "Partner", "Associate",
  // French titles (Quebec-specific)
  "PDG", "Président", "Présidente",
  "Directeur Général", "Directrice Générale", "DG",
  "Directeur", "Directrice",
  "Vice-Président", "Vice-Présidente", "VP",
  "Secrétaire", "Trésorier", "Administrateur", "Administratrice",
  "Gérant", "Gérante", "Gestionnaire",
  "Chef de projet", "Project Manager",
  "Conseiller", "Consultant",
  "Responsable", "Manager",
  "Coordinateur", "Coordonnatrice",
];

// Common executive name patterns in Quebec companies
const EXECUTIVE_NAME_PATTERNS = [
  // Last name followed by title
  /([A-ZÀ-ÿ][a-zà-ÿ]+)\s+(?:[A-Z][a-zà-ÿ]+\s+)?(?:Pr[ée]sident(?:e)?|Directeur|Directrice|DG|PDG|Fondateur|Propriétaire|Gérant|Gérante|CEO|CFO|COO|GM|MD|VP|Directeur Général|Vice[- ]Pr[ée]sident|Secrétaire|Trésorier|Administrateur|Associate|Partner)\b/gi,
  // Title followed by last name
  /(?:(?:Pr[ée]sident(?:e)?|Directeur|Directrice|DG|PDG|Fondateur|Propriétaire|Gérant|Gérante|CEO|CFO|COO|GM|MD|VP|Directeur Général|Vice[- ]Pr[ée]sident|Secrétaire|Trésorier|Administrateur)\s*[:,–—-]\s*)?([A-ZÀ-ÿ][a-zà-ÿ]+(?:\s+[A-ZÀ-ÿ][a-zà-ÿ]+)?)\b/gi,
];

/**
 * How close a hostname is to the company name. Used so we only ever treat a
 * site as "the company website" when its domain really looks like the company.
 */
function nameMatchesHost(token: string, host: string, originalName?: string): boolean {
  if (!token || token.length < 3) return false;
  const base = (host.split(".")[0] ?? "").replace(/[^a-z0-9]/g, "");
  if (!base || base.length < 3) return false;
  const flat = host.replace(/[^a-z0-9]/g, "");
  if (flat.includes(token) || token.includes(base)) return true;
  const head = token.slice(0, Math.max(4, Math.min(6, token.length)));
  if (base.startsWith(head) || token.startsWith(base.slice(0, 5))) return true;

  // Check distinctive words from originalName or token
  const nameToParse = originalName || token;
  const words = nameToParse
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !["inc", "ltee", "corp", "ltd", "cie", "coop", "canada", "quebec"].includes(w));
  for (const w of words) {
    if (w.length >= 4 && (base.includes(w) || w.includes(base))) return true;
  }
  // Check acronym initials (e.g. vdb in dentistesvdb for Val des Brises)
  if (words.length >= 2) {
    const initials = words.map((w) => w[0]).join("");
    if (initials.length >= 2 && base.includes(initials)) return true;
    for (let i = 0; i < words.length - 1; i++) {
      const slice2 = words.slice(i, i + 2).map((w) => w[0]).join("");
      const slice3 = words.slice(i, i + 3).map((w) => w[0]).join("");
      if (slice2.length === 2 && base.endsWith(slice2)) return true;
      if (slice3.length === 3 && base.includes(slice3)) return true;
    }
  }
  return false;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})/g;

const VALID_CANADIAN_AREA_CODES = new Set([
  "418", "581", "367", "450", "579", "514", "438", "819", "873",
  "800", "888", "877", "866", "855", "844", "833",
  "204", "226", "236", "249", "250", "289", "306", "343", "403",
  "416", "431", "506", "519", "587", "604", "613", "639", "647",
  "705", "709", "778", "780", "782", "807", "825", "867", "902", "905",
]);

function formatValidCanadianPhone(p: string): string | null {
  if (!p) return null;
  const digits = p.replace(/\D/g, "");
  const num = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (num.length !== 10) return null;
  const area = num.slice(0, 3);
  if (!VALID_CANADIAN_AREA_CODES.has(area)) return null;
  return `(${area}) ${num.slice(3, 6)}-${num.slice(6)}`;
}

const TITLE_WORDS =
  "(?:pr[ée]sident(?:e)?(?:[- ]directeur[- ]g[ée]n[ée]ral)?|vice[- ]pr[ée]sident(?:e)?|" +
  "direct(?:eur|rice)(?:\\s+g[ée]n[ée]ral(?:e)?|\\s+d'[ée]tudes|\\s+des\\s+[ée]tudes)?|" +
  "propri[ée]taire|fondat(?:eur|rice)|associ[ée](?:e)?|g[ée]rant(?:e)?|administrat(?:eur|rice)|" +
  "recteur|rectrice|doyen(?:ne)?|principal(?:e)?|provost|chancellor|coordonnat(?:eur|rice)|" +
  "secr[ée]taire(?:\\s+g[ée]n[ée]ral(?:e)?|[- /]tr?[ée]sori[èe]re|[- /]tr?[ée]sorier)?|tr?[ée]sorier(?:i[èe]re)?|dg|pdg|" +
  "chief executive officer|ceo|cfo|coo|cto|cmo|cro|president|owner|founder|" +
  "general manager|managing director|partner|executive director|director|vp|vice[- ]president|" +
  "dentiste|chirurgien(?:ne)?(?:\\s+dentiste)?|docteur(?:e)?|dr|m[ée]decin|avocat(?:e)?|notaire|comptable|gestionnaire)";

export type OsintOptions = {
  /** Search engines + snippet mining (always on). */
  web?: boolean | undefined;
  /** Look for the company's LinkedIn page and mine it for contacts. */
  linkedin?: boolean | undefined;
  /** Look for the company's Facebook page (public "about" data often exposes an email). */
  facebook?: boolean | undefined;
  /** Guess the domain directly (name.com / name.ca) when search finds nothing. */
  domainGuess?: boolean | undefined;
  /** Crawl sitemap.xml + common contact/about/team paths. */
  deepCrawl?: boolean | undefined;
  /** Use Serper.dev (Google results + Maps places) when the worker has SERPER_API_KEY. */
  serper?: boolean | undefined;
  /** Deprecated and ignored: email addresses are never generated from names. */
  patternEmails?: boolean | undefined;
  /** Query public company-registry mirrors (b2bhint, opencorporates…) by NEQ. */
  registry?: boolean | undefined;
  /** Mine business directories (pages jaunes, yelp, canada411…). */
  directories?: boolean | undefined;
  /** Extra free-text keywords the user wants included in every search query. */
  keywords?: string | undefined;
  /** Geographic scope appended to every query, e.g. "Canada" or "Québec, Canada". */
  region?: string | undefined;
  /** Reject results hosted on foreign country domains (keeps .ca/.com/.net/.org). */
  countryLock?: boolean | undefined;
  /** Extra sites the user wants searched and crawled thoroughly (hostnames). */
  customSites?: string[] | undefined;
  /** Accept generic mailboxes (info@, contact@) when no executive email exists. */
  allowGenericEmail?: boolean | undefined;
  /**
   * Lets the OSINT worker label a company "Direction - <Company>" when no named
   * person exists. The label itself is applied after scoring (see enrich.server),
   * so placeholder names never inflate a confidence score.
   */
  institutionalFallback?: boolean | undefined;
  /** Cancels outstanding work when this company reaches its deadline. */
  signal?: AbortSignal | undefined;
  /** When this company's deadline ends (ms since epoch): the worker is told to stop in time. */
  deadlineAt?: number | undefined;
  /** Batch option: the worker skips social searches that keep finding nothing (saves Serper credits). */
  creditSaver?: boolean | undefined;
};

export type Evidence = {
  /** Generic mailbox candidates (info@, contact@…) on the company's own domain. */
  genericCandidates: string[];
  domain: string | null;
  emails: string[];
  phones: string[];
  people: { name: string; title: string; email?: string | null; phone?: string | null }[];
  snippets: string[];
  pagesScraped: number;
  socials: {
    linkedin: string | null;
    facebook: string | null;
    instagram?: string | null;
    google_maps?: string | null;
    [key: string]: string | null | undefined;
  };
  patternCandidates: string[];
  trail: string[];
  address: string | null;
  registryUrl: string | null;
  registryName: string | null;
  /** Legal status from a public registry mirror, e.g. "DISSOLVED". */
  companyStatus: string | null;
  /** Hosts that agreed on the legal status above. */
  statusSources: string[];
  /** How many independent hosts confirmed the status (0 = unconfirmed). */
  statusConfirmations: number;
  /** Every raw status reading, including the discarded ones. */
  statusVotes: StatusVote[];
  /** Every page URL that was successfully read while building this evidence. */
  sourceUrls: string[];
  /** Detailed raw execution sources with HTML previews for data extraction provenance. */
  rawExecutionSources: Array<{
    url: string;
    selector: string;
    extraction_points: string[];
    html_preview: string;
  }>;
  /** Pages the worker could not use and why (captcha, firewall, HTTP error, timeout...). */
  hurdles?: string[];
};

/** Worker log lines that explain a page or source that did not work. */
const HURDLE_LINE =
  /CAPTCHA|PAGE FAILED|Blocked by the site's firewall|not readable directly|Google Maps FAILED|Google Maps: no business|Guessed domain \S+ skipped|could not be opened|company deadline reached|NO search results at all|Browser initialization warning|worker internal error/i;

export type StatusVote = {
  /** Normalised verdict. */
  status: "ACTIVE" | "DISSOLVED" | "INACTIVE";
  /** The literal text the verdict was read from. */
  raw: string;
  host: string;
  /** True when it came from an explicit "Status: …" field, not loose prose. */
  labeled: boolean;
};

const DISSOLVED_RE = /\b(dissolved|dissoute|dissolution\s+(?:completed|date)|radi[ée]e?(?:\s+d'?office)?|struck\s+off|cancelled|annul[ée]e)\b/i;
const INACTIVE_RE = /\b(inactive|inactif|suspended|suspendue|non\s+conforme)\b/i;
const ACTIVE_RE = /\b(active|actif|immatricul[ée]e?|in\s+good\s+standing|en\s+vigueur)\b/i;
// "Dissolution date: —" / "Date de dissolution : " with nothing after it is the
// single biggest source of false "DISSOLVED" readings on registry mirrors.
const EMPTY_DISSOLUTION_RE = /(dissolution[^:\n]{0,20}[:\-–]\s*(?:—|-|n\/?a|none|aucune|null)?\s*(?:$|[\n<|]))/i;

const STATUS_LABEL_RE =
  /(?:statut(?:\s+juridique)?|[ée]tat(?:\s+de\s+l'?entreprise)?|legal\s*status|company\s*status|current\s*status|status|standing)\s*[:\-–]{1,2}\s*([^\n<>|;]{2,60})/gi;

function classify(text: string): StatusVote["status"] | null {
  if (DISSOLVED_RE.test(text) && !EMPTY_DISSOLUTION_RE.test(text)) return "DISSOLVED";
  if (INACTIVE_RE.test(text)) return "INACTIVE";
  if (ACTIVE_RE.test(text)) return "ACTIVE";
  return null;
}

/** Reads every legal-status signal out of a page, keeping its provenance. */
export function collectStatusVotes(text: string, host: string): StatusVote[] {
  const votes: StatusVote[] = [];
  const body = text.slice(0, 20_000);

  STATUS_LABEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STATUS_LABEL_RE.exec(body))) {
    const raw = (m[1] ?? "").replace(/\s+/g, " ").trim();
    const verdict = classify(raw);
    if (verdict) votes.push({ status: verdict, raw: raw.slice(0, 60), host, labeled: true });
  }

  if (votes.length === 0) {
    const verdict = classify(body.slice(0, 4000));
    if (verdict) {
      const raw = body.match(verdict === "DISSOLVED" ? DISSOLVED_RE : verdict === "INACTIVE" ? INACTIVE_RE : ACTIVE_RE)?.[0] ?? verdict;
      votes.push({ status: verdict, raw: raw.slice(0, 60), host, labeled: false });
    }
  }
  return votes;
}

/**
 * Turns raw readings into a verdict. A destructive verdict (DISSOLVED /
 * INACTIVE) needs either an explicit "Status: …" field on a registry page, or
 * two independent hosts saying the same thing. Anything weaker stays unknown,
 * because loose prose on directory pages says "dissolved" far too often.
 */
export function resolveStatus(votes: StatusVote[]): {
  status: string | null;
  sources: string[];
  confirmations: number;
} {
  const groups = new Map<string, StatusVote[]>();
  for (const v of votes) {
    const list = groups.get(v.status) ?? [];
    list.push(v);
    groups.set(v.status, list);
  }
  const scored = Array.from(groups.entries()).map(([status, list]) => {
    const hosts = Array.from(new Set(list.map((v) => v.host).filter(Boolean)));
    const labeledHosts = Array.from(new Set(list.filter((v) => v.labeled).map((v) => v.host).filter(Boolean)));
    return { status, hosts, labeledHosts, weight: labeledHosts.length * 2 + hosts.length };
  });
  scored.sort((a, b) => b.weight - a.weight);
  const top = scored[0];
  if (!top) return { status: null, sources: [], confirmations: 0 };

  const destructive = top.status !== "ACTIVE";
  const confirmed = destructive
    ? top.labeledHosts.length >= 1 || top.hosts.length >= 2
    : top.labeledHosts.length >= 1 || top.hosts.length >= 1;
  if (!confirmed) return { status: null, sources: top.hosts, confirmations: 0 };

  return {
    status: top.status,
    sources: top.hosts.slice(0, 5),
    confirmations: Math.max(top.hosts.length, top.labeledHosts.length),
  };
}

/** Back-compat single-page reader. */
export function extractStatus(text: string): string | null {
  return resolveStatus(collectStatusVotes(text, "page")).status;
}



/**
 * Optional external render worker (local/self-hosted Playwright + Scrapy service).
 * When OSINT_WORKER_URL is set, every page load in the pipeline is routed through
 * it so JS-rendered and bot-protected pages become readable. Falls back silently
 * to plain HTTP when the worker is absent or fails.
 */
let runtimeWorker: { url: string | null; secret: string | null } = { url: null, secret: null };

/** Set per-user worker config (from user_settings) before running a batch. */
export function setWorkerConfig(cfg: { url?: string | null; secret?: string | null }) {
  runtimeWorker = { url: cfg.url?.trim() || null, secret: cfg.secret?.trim() || null };
}

export function decodeCloudflareEmail(cfHex: string): string {
  try {
    const k = parseInt(cfHex.slice(0, 2), 16);
    let out = "";
    for (let i = 2; i < cfHex.length; i += 2) {
      out += String.fromCharCode(parseInt(cfHex.slice(i, i + 2), 16) ^ k);
    }
    return out;
  } catch {
    return "";
  }
}

export function unmaskCloudflareEmails(html: string): string {
  if (!html || (!html.includes("email-protection") && !html.includes("data-cfemail"))) {
    return html;
  }
  let res = html.replace(
    /href=["'](?:(?:\/cdn-cgi\/l\/email-protection#|#))([a-fA-F0-9]{4,})["']/gi,
    (_, hex) => {
      const decoded = decodeCloudflareEmail(hex);
      return decoded ? `href="mailto:${decoded}"` : _;
    },
  );
  res = res.replace(
    /data-cfemail=["']([a-fA-F0-9]{4,})["'][^>]*>(?:\[email&#160;protected\]|\[email protected\])?</gi,
    (_, hex) => {
      const decoded = decodeCloudflareEmail(hex);
      return decoded ? `>${decoded}<` : _;
    },
  );
  return res;
}

const STATIC_ASSET_EXT =
  /\.(?:css|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|webmanifest|map|js)(?:\?.*)?$/i;

async function workerFetch(url: string, timeoutMs: number, parentSignal?: AbortSignal): Promise<string | null> {
  if (STATIC_ASSET_EXT.test(url)) return null;
  const base = runtimeWorker.url ?? process.env["OSINT_WORKER_URL"];
  const secret = runtimeWorker.secret ?? process.env["OSINT_WORKER_SECRET"];
  if (!base) return null;
  try {
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    parentSignal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), Math.min(Math.max(timeoutMs, 8_000), 25_000));
    const res = await fetch(`${base.replace(/\/$/, "")}/render`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "ngrok-skip-browser-warning": "true",
        "user-agent": "RECYC-OSINT/1.0",
        ...(secret ? { "x-worker-secret": secret } : {}),
      },
      body: JSON.stringify({ url }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", abort);
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; status?: number; html?: string; text?: string };
    if (data.ok === false || (data.status && data.status >= 400)) return null;
    const body = data.html ?? data.text ?? null;
    return body ? unmaskCloudflareEmails(body.slice(0, 400_000)) : null;
  } catch {
    return null;
  }
}

export type WorkerOsintResult = {
  emails: string[];
  trustedEmails: string[];
  phones: string[];
  people: { name: string; title: string; email?: string | null; phone?: string | null }[];
  domain: string | null;
  address: string | null;
  linkedin: string | null;
  facebook: string | null;
  socials?: Record<string, string>;
  texts: string[];
  trail: string[];
  /** The worker's complete step log (used to spot guessed emails; not stored). */
  fullLog?: string[];
  /** Which search engines answered for this company (newer workers). */
  searchSummary?: string | null;
  rawExecutionSources?: Array<{
    url: string;
    selector: string;
    extraction_points: string[];
    html_preview: string;
  }>;
};

/**
 * Full-context OSINT handoff: instead of asking the worker to render one URL,
 * we hand it the whole company context and let the local toolchain
 * (theHarvester / SpiderFoot / holehe / custom spiders) do the discovery.
 * Optional — silently skipped when the worker has no /osint endpoint.
 */
export async function workerOsint(input: {
  company_name: string;
  neq: string | null;
  city: string | null;
  postal_code: string | null;
  address?: string | null;
  region: string;
  keywords: string;
  sites: string[];
  activity?: string | null;
  trade_names?: string[];
  institutional_fallback?: boolean;
  sources?: Record<string, boolean>;
  /** Contact named in the uploaded file: the worker looks for this person's own address. */
  contact_name?: string | null;
  contact_title?: string | null;
  /** Phone given in the uploaded file: a guessed site must show it (or the address) to be accepted. */
  contact_phone?: string | null;
  /** Seconds the worker may spend before returning what it has found. */
  time_budget_s?: number;
  /** Website given in the uploaded file: crawled directly instead of searched for. */
  domain?: string | null;
}, parentSignal?: AbortSignal): Promise<WorkerOsintResult | null> {
  const base = runtimeWorker.url ?? process.env["OSINT_WORKER_URL"];
  const secret = runtimeWorker.secret ?? process.env["OSINT_WORKER_SECRET"];
  if (!base) return null;
  try {
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    parentSignal?.addEventListener("abort", abort, { once: true });
    const budgetMs = typeof input.time_budget_s === "number" ? (input.time_budget_s + 25) * 1000 : 200_000;
    const timer = setTimeout(() => ctrl.abort(), Math.min(200_000, budgetMs));
    const res = await fetch(`${base.replace(/\/$/, "")}/osint`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "ngrok-skip-browser-warning": "true",
        "user-agent": "RECYC-OSINT/1.0",
        ...(secret ? { "x-worker-secret": secret } : {}),
      },
      // Send every alias the local worker might expect (company / company_name,
      // sites / extra_sites) so schema differences never cause a 422.
      body: JSON.stringify({
        ...input,
        company: input.company_name,
        extra_sites: input.sites,
        province: "Quebec",
        country: "Canada",
        activity: input.activity ?? null,
        trade_names: input.trade_names ?? [],
        // Updated workers skip their "Direction - X" fallback unless this is true,
        // and never generate first.last@ addresses.
        institutional_fallback: input.institutional_fallback === true,
        generate_patterns: false,
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", abort);
    if (!res.ok) return null;
    const d = (await res.json()) as Partial<WorkerOsintResult> & { ok?: boolean; trusted_emails?: string[] };
    if (d.ok === false) return null;
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    const DUMMY_EMAIL_PATTERNS = /^(?:name|user|email|yourname|sample|test|dummy|username|someone|first\.last|firstname\.lastname|john\.doe|johndoe|nom|prenom|utilisateur|courriel)@/i;
    const DUMMY_DOMAINS = /^(?:example\.(?:com|ca)|exemple\.(?:com|ca)|domaine\.(?:com|ca)|domain\.(?:com|ca)|placeholder\.com|test\.com|securityeye\.com|security\.com)$/i;

    const sanitizeEmailList = (list: unknown[]): string[] =>
      list
        .filter((e): e is string => typeof e === "string" && Boolean(e.trim()))
        .map((e) => repairEscapedEmail(e.trim().toLowerCase()))
        .filter((e, i, arr) => arr.indexOf(e) === i)
        .filter((e) => {
          if (DUMMY_EMAIL_PATTERNS.test(e)) return false;
          if (isPlaceholderEmail(e)) return false;
          // hosting firewall / abuse mailboxes and website vendors (site-firewall@d2cmedia.ca)
          if (/^(?:site-firewall|firewall|abuse|postmaster|hostmaster|mailer-daemon|dmca)@/.test(e)) return false;
          const at = e.split("@");
          if (at.length !== 2) return false;
          const ed = cleanDomain(at[1]) || at[1]?.trim().toLowerCase();
          if (!ed || DUMMY_DOMAINS.test(ed)) return false;
          if (/(?:^|\.)d2cmedia\.(?:ca|com)$/.test(ed)) return false;
          return isFreeMailDomain(ed) || !isBlockedSite(ed);
        });

    const rawSocials = (d as any).socials ?? {};
    const socials: Record<string, string> = {};
    if (rawSocials && typeof rawSocials === "object") {
      for (const [k, v] of Object.entries(rawSocials)) {
        if (typeof v === "string" && v.trim()) {
          socials[k] = v.trim();
        }
      }
    }

    return {
      emails: sanitizeEmailList(d.emails ?? []).slice(0, 60),
      trustedEmails: sanitizeEmailList(d.trusted_emails ?? []).slice(0, 20),
      phones: (d.phones ?? [])
        .filter((e): e is string => typeof e === "string")
        .map((p) => formatValidCanadianPhone(p))
        .filter((p): p is string => Boolean(p))
        .filter((p, i, arr) => arr.indexOf(p) === i)
        .slice(0, 10),
      people: (d.people ?? [])
        .filter((p) => p && typeof p.name === "string")
        .map((p) => {
          const ownEmail = typeof p.email === "string" ? sanitizeEmailList([p.email])[0] ?? null : null;
          const ownPhone = typeof p.phone === "string" ? formatValidCanadianPhone(p.phone) : null;
          return { name: p.name, title: p.title ?? "", email: ownEmail, phone: ownPhone };
        })
        .slice(0, 40),
      domain: str(d.domain),
      address: str(d.address),
      linkedin: str(d.linkedin) ?? socials["linkedin.com"] ?? null,
      facebook: str(d.facebook) ?? socials["facebook.com"] ?? null,
      socials,
      texts: (d.texts ?? []).filter((t) => typeof t === "string").map((t) => t.slice(0, 12_000)).slice(0, 25),
      trail: (d.trail ?? []).filter((t) => typeof t === "string").slice(0, 25),
      fullLog: (Array.isArray((d as any).log) ? ((d as any).log as unknown[]) : [])
        .filter((t): t is string => typeof t === "string")
        .slice(-400),
      searchSummary: typeof (d as any).search_summary === "string" ? ((d as any).search_summary as string) : null,
      rawExecutionSources: ((d.rawExecutionSources ?? (d as any).raw_execution_sources ?? []) as any[]).slice(0, 20),
    };
  } catch {
    return null;
  }
}

const SEARCH_ENGINE_HOSTS = [
  "search.brave.com",
  "search.yahoo.com",
  "ca.search.yahoo.com",
  "bing.com",
  "duckduckgo.com",
  "mojeek.com",
  "google.com",
  "google.ca",
];

function isSearchEngineUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return SEARCH_ENGINE_HOSTS.some((sh) => host === sh || host.endsWith("." + sh));
  } catch {
    return false;
  }
}

async function safeFetch(url: string, timeoutMs = 8000, parentSignal?: AbortSignal): Promise<string | null> {
  const isSearch = isSearchEngineUrl(url);
  // Fast path first. Playwright is reserved for blocked/JS-only pages instead
  // of opening Chromium for every ordinary HTML response. Never offload search SERPs to browser worker!
  try {
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    parentSignal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(url, {
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml,application/xml,*/*",
        "accept-language": "fr-CA,fr;q=0.9,en;q=0.8",
      },
      signal: ctrl.signal,
      redirect: "follow",
    });
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", abort);
    if (!res.ok) {
      if (res.status === 404 || isSearch) return null;
      return await workerFetch(url, timeoutMs, parentSignal);
    }
    const type = res.headers.get("content-type") ?? "";
    if (type && !/(html|text|xml|json)/i.test(type)) return null;
    const text = (await res.text()).slice(0, 400_000);
    if (text.length >= 600 && !/just a moment|cf-challenge|challenge-platform/i.test(text)) return unmaskCloudflareEmails(text);
  } catch {
    // Browser fallback below.
  }
  if (isSearch) return null;
  return await workerFetch(url, timeoutMs, parentSignal);
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

function isUsableHost(h: string | null): boolean {
  return Boolean(h && !BAD_DOMAINS.some((b) => h === b || h.endsWith(`.${b}`)));
}

/**
 * ccTLDs that mean the page is about a company in another country. Canadian
 * businesses live on .ca or on the neutral gTLDs, so anything else is noise
 * from a similarly named foreign company.
 */
const FOREIGN_TLDS =
  /\.(fr|uk|co\.uk|us|au|in|de|es|it|nl|be|ch|br|mx|za|ie|nz|pl|pt|ru|cn|jp|se|no|dk|fi|at|gr|tr|ae|sg|hk|ph|my|id|il|ar|cl|co|pe|ma|dz|tn|lu)$/i;

function inRegion(host: string | null, countryLock: boolean): boolean {
  if (!host || !countryLock) return true;
  return !FOREIGN_TLDS.test(host);
}

const CANADA_MARKER = /\b(canada|canadian|qu[ée]bec|montreal|montr[ée]al|ottawa|toronto|vancouver|calgary|edmonton|winnipeg|halifax|\b(?:QC|ON|BC|AB|MB|SK|NB|NS|PE|NL|YT|NT|NU)\b|[A-Z]\d[A-Z][ -]?\d[A-Z]\d)\b/i;
const FOREIGN_LOCATION_MARKER = /\b(france|paris|lyon|marseille|belgique|belgium|suisse|switzerland|united kingdom|royaume-uni|australia|australie|united states|retournac|nantes|bordeaux|strasbourg|lille|toulouse|nice|rennes|rouen)\b/i;

function evidenceMatchesCompany(text: string, company: string, neq: string | null): boolean {
  return mentionsCompany(text, companyTokens(company), neq, null);
}

function isCanadianEvidence(text: string, url: string): boolean {
  return (hostOf(url) ?? "").endsWith(".ca") || CANADA_MARKER.test(text);
}

async function duckduckgo(query: string) {
  const html = await safeFetch(
    `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}&kl=ca-fr`,
  );
  if (!html) return { links: [] as string[], snippets: [] as string[] };
  const links: string[] = [];
  for (const m of html.matchAll(/<a[^>]+href="([^"]+)"[^>]*class="result-link"/gi)) {
    let href = m[1]!.replace(/&amp;/g, "&");
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]!);
    if (href.startsWith("//")) href = `https:${href}`;
    if (href.startsWith("http") && links.length < 15) links.push(href);
  }
  const snippets: string[] = [];
  for (const m of html.matchAll(/<td[^>]*class="result-snippet"[^>]*>([\s\S]*?)<\/td>/gi)) {
    const text = stripHtml(m[1]!);
    if (text && snippets.length < 8) snippets.push(text.slice(0, 300));
  }
  return { links, snippets };
}

/** Brave HTML SERP — currently the most reliable non-API engine here. */
async function brave(query: string) {
  const html = await safeFetch(
    `https://search.brave.com/search?q=${encodeURIComponent(query)}&country=ca`,
    10_000,
  );
  if (!html) return { links: [] as string[], snippets: [] as string[] };
  const links: string[] = [];
  for (const m of html.matchAll(
    /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*class="[^"]*svelte-14r20fy[^"]*"/gi,
  )) {
    const href = m[1]!.replace(/&amp;/g, "&");
    if (!/search\.brave\.com|imgs\.search\.brave/.test(href) && links.length < 20) {
      links.push(href);
    }
  }
  const snippets: string[] = [];
  for (const m of html.matchAll(
    /<div class="snippet-content[^"]*"[^>]*>([\s\S]*?)<\/div>/gi,
  )) {
    const text = stripHtml(m[1]!);
    if (text && snippets.length < 10) snippets.push(text.slice(0, 300));
  }
  return { links, snippets };
}

/** Bing: results live in <li class="b_algo"> blocks, sometimes behind /ck/a. */
async function bing(query: string) {
  const html = await safeFetch(
    `https://www.bing.com/search?q=${encodeURIComponent(query)}&cc=CA&setlang=fr`,
  );
  if (!html) return { links: [] as string[], snippets: [] as string[] };
  const links: string[] = [];
  const push = (href: string) => {
    if (
      href.startsWith("http") &&
      !/(^|\.)(bing\.com|microsoft\.com|msn\.com|r\.bing\.com)/.test(hostOf(href) ?? "") &&
      links.length < 25
    ) {
      links.push(href);
    }
  };
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    const head = block.slice(0, 3000);
    const direct = head.match(/href="(https?:\/\/[^"]+)"/i);
    if (direct) push(direct[1]!.replace(/&amp;/g, "&"));
    const ck = head.match(/[?&]u=a1([A-Za-z0-9_-]{16,})/);
    if (ck) {
      try {
        const decoded = Buffer.from(
          ck[1]!.replace(/-/g, "+").replace(/_/g, "/"),
          "base64",
        ).toString("utf8");
        push(decoded);
      } catch {
        /* skip */
      }
    }
  }
  const snippets: string[] = [];
  for (const m of html.matchAll(/<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/gi)) {
    const text = stripHtml(m[1]!);
    if (text && snippets.length < 8) snippets.push(text.slice(0, 300));
  }
  return { links, snippets };
}

/** Yahoo: every result link is an r.search.yahoo.com redirect carrying RU=<url>. */
async function yahoo(query: string) {
  const html = await safeFetch(`https://search.yahoo.com/search?p=${encodeURIComponent(query)}`);
  if (!html) return { links: [] as string[], snippets: [] as string[] };
  const links: string[] = [];
  for (const m of html.matchAll(/\/RU=([^/]+)\/R[KS]=/g)) {
    try {
      const url = decodeURIComponent(m[1]!);
      if (url.startsWith("http") && links.length < 20) links.push(url);
    } catch {
      /* skip */
    }
  }
  const snippets: string[] = [];
  for (const m of html.matchAll(/<div class="compText[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)) {
    const text = stripHtml(m[1]!);
    if (text && snippets.length < 8) snippets.push(text.slice(0, 300));
  }
  return { links, snippets };
}

async function mojeek(query: string) {
  const html = await safeFetch(`https://www.mojeek.com/search?q=${encodeURIComponent(query)}`);
  if (!html) return { links: [] as string[], snippets: [] as string[] };
  const links: string[] = [];
  for (const m of html.matchAll(/<a[^>]+class="ob"[^>]+href="(https?:\/\/[^"]+)"/gi)) {
    if (links.length < 15) links.push(m[1]!.replace(/&amp;/g, "&"));
  }
  const snippets: string[] = [];
  for (const m of html.matchAll(/<p class="s">([\s\S]*?)<\/p>/gi)) {
    const text = stripHtml(m[1]!);
    if (text && snippets.length < 8) snippets.push(text.slice(0, 300));
  }
  return { links, snippets };
}

/** Multi-engine HTML search — returns result links + snippets. */
export async function webSearch(query: string): Promise<{ links: string[]; snippets: string[] }> {
  const engines = await Promise.all([
    brave(query),
    bing(query),
    yahoo(query),
    duckduckgo(query),
    mojeek(query),
  ]);
  return {
    links: Array.from(new Set(engines.flatMap((e) => e.links))),
    snippets: engines.flatMap((e) => e.snippets),
  };
}

function collectEmails(text: string, domainHint: string | null, companyName?: string | null): string[] {
  return Array.from(new Set((unescapeForEmails(text).match(EMAIL_IN_TEXT_RE) ?? []).map((e) => repairEscapedEmail(e.toLowerCase()))))
    .filter((e) => !/\.(png|jpg|jpeg|gif|svg|webp|css|js)$/.test(e))
    .filter((e) => !isPlaceholderEmail(e))
    .filter((e) => {
      const at = e.split("@");
      const local = at[0]?.trim();
      const domain = cleanDomain(at[1]) || at[1]?.trim().toLowerCase();
      if (!local || !domain) return false;
      // Filter out technical boilerplate, tracking, and blocked platforms
      if (
        /(sentry|example|domain\.com|wixpress|godaddy|squarespace|wordpress|shopify|cloudflare|email\.com|yourdomain|schema\.org)/.test(
          e,
        )
      ) {
        return false;
      }
      if (!isFreeMailDomain(domain) && isBlockedSite(domain)) return false;
      return true;
    })
    .sort((a, b) => {
      const score = (x: string) => {
        const lx = x.split("@")[0] || "";
        const dx = cleanDomain(x.split("@")[1]) || x.split("@")[1] || "";
        let s = 0;

        // Domain match gets highest priority
        if (domainHint && (x.endsWith(`@${domainHint}`) || dx === domainHint)) s -= 10;
        else if (domainHint && !isFreeMailDomain(dx)) s += 2;

        // Company name match in email local part gets high priority
        if (companyName && emailMatchesCompany(x, companyName)) s -= 8;

        // Executive keywords (Quebec/France/Belgium)
        if (
          /^(direction|president|pdg|proprietaire|fondateur|dirigeant|directeur|directrice|gerant|gerante|ceo|cf|coo|cto|cmo|cro|gm|md|vp|responsable|manager|chef|ex\.)/.test(
            lx,
          )
        )
          s -= 5;
        if (/^(info|contact|admin|ventes|sales|service|support|bureau|accueil|comptabilite|accounting|courriel|email)@?/.test(lx))
          s -= 2;
        if (/^(noreply|no-reply|donotreply|webmaster|postmaster|privacy|abuse|adresse|courriel)@?/.test(lx)) s += 6;

        // Personal email indicators (first.last, flast, first, etc.)
        if (/^[a-z]{2,}[._-][a-z]{2,}$/.test(lx)) s -= 3; // first.last pattern
        if (/^[a-z]{4,}$/.test(lx)) s -= 1; // plain name

        return s;
      };
      return score(a) - score(b);
    })
    .slice(0, 15);
}

function collectPhones(text: string): string[] {
  if (!text) return [];
  const matches = text.match(PHONE_RE) ?? [];
  const res: string[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    const formatted = formatValidCanadianPhone(m);
    if (formatted && !seen.has(formatted)) {
      seen.add(formatted);
      res.push(formatted);
    }
  }
  return res.slice(0, 4);
}

const NON_NAME_WORDS = new Set([
  "united", "states", "america", "americas", "china", "canada", "quebec", "montreal", "france",
  "paris", "europe", "asia", "pacific", "kingdom", "africa", "japan", "australia", "germany",
  "ireland", "scotland", "netherlands", "hong", "kong", "chancellor", "president", "director",
  "partner", "lead", "officer", "manager", "operations", "senior", "global", "regional", "country",
  "national", "appointed", "search", "about", "contact", "read", "view", "show", "refine", "explore",
  "useful", "terms", "policy", "privacy", "cookies", "legal", "copyright", "rights", "reserved",
  "open", "roles", "case", "studies", "insights", "services", "expertise", "people", "team",
  "executive", "board", "chair", "trust", "group", "holdings", "associates", "consultants",
  "as", "pro", "or", "for", "and", "the", "our", "dr", "mr", "mrs", "ms", "prof", "mme",
  "notre", "votre", "equipe", "équipe", "clinique", "dentaire", "centre", "cabinet", "bureau",
  "conseil", "administration", "gouvernance", "direction", "membres", "personnel", "staff",
  "denturologiste", "hygiéniste", "hygieniste", "assistante", "assistant", "réceptionniste", "receptionniste",
  "infirmier", "infirmière", "technicien", "technicienne",
  // Mechanical, business, medical and trade keywords
  "rotating", "equipment", "specialist", "specialists", "millwright", "machinist", "machinists",
  "mechanic", "mechanics", "engineering", "engineer", "engineers", "industrial", "precision",
  "maintenance", "technologies", "technology", "solutions", "service", "products", "product",
  "systems", "system", "dentisterie", "dentaires", "général", "générale", "general", "generale",
  "implantologie", "orthodontie", "endodontie", "parodontie", "esthétique", "esthetique",
  "soins", "santé", "sante", "médical", "medical", "médicale", "medicale",
  "commercial", "commerciale", "residentiel", "résidentiel", "residentielle", "résidentielle",
  "industriel", "industrielle", "cuisine", "restaurant", "menu", "bar", "cafe", "café", "bistro",
  "bistrot", "pizzéria", "pizzeria", "traiteur", "catering", "garderie", "educative", "éducative",
  "garderies", "pouponnière", "pouponniere", "gardienne", "transport", "logistique", "livraison",
  "shipping", "freight", "trucking", "construction", "renovation", "rénovation", "toiture",
  "maçonnerie", "maconnerie", "peinture", "gestion", "consulting", "consultation", "comptabilité",
  "comptabilite", "finance", "finances", "radio", "diffusion", "station", "communautaire",
  "musique", "spectacle", "accueil", "home", "welcome", "index", "portal", "page", "site",
  "website", "mission", "vision", "valeurs", "values", "history", "histoire", "temoignages",
  "témoignages", "reviews", "avis", "faq", "heures", "hours", "horaire", "schedule", "location",
  "emplacement", "adresse", "address", "telephone", "téléphone", "courriel", "email", "contactez",
  "suivez", "follow", "social",
  // Financial, currency and market terms to reject market ticker / forex leakage
  "rupiah", "rupee", "dollar", "euro", "indonesian", "currency", "currencies",
  "devises", "taux", "bourse", "action", "actions", "capital", "banque", "monnaie",
  "monetaire", "monétaire", "exchange", "trading", "crypto", "bitcoin", "ethereum",
  // International, diplomatic, and governmental organizations / titles
  "fonds", "international", "internationale", "organisation", "organization", "fmi", "imf",
  "onu", "kosovo", "pristina", "serbie", "albanie", "parlement", "gouvernement",
  "ministere", "ministère", "republique", "république",
  // Department, inquiry, and order keywords
  "inquiries", "inquiry", "requests", "request", "demandes", "demande", "soumissions",
  "soumission", "commandes", "commande", "questions", "question"
]);

export function isInstitutionalName(name: string): boolean {
  if (!name) return false;
  const n = name.trim().toLowerCase();
  return (
    n.startsWith("direction") ||
    n.startsWith("administration") ||
    n.startsWith("gouvernance") ||
    n.startsWith("secrétariat") ||
    n.startsWith("secretariat") ||
    n.startsWith("bureau")
  );
}

export function cleanPersonName(raw: string): string {
  if (isInstitutionalName(raw)) {
    return raw.replace(/^#+\s*/, "").replace(/^\[([^\]]+)\].*$/, "$1").trim();
  }
  return raw
    .replace(/^#+\s*/, "")
    .replace(/^\[([^\]]+)\].*$/, "$1")
    .replace(/^(?:Dr\.?|Dre\.?|Me\.?|Mme\.?|Mr\.?|Ms\.?|Prof\.?)\s*/i, "")
    .replace(
      /\s*(?:vice|pr[ée]sident(?:e)?|direct(?:eur|rice)|president|ceo|owner|fondat(?:eur|rice)|associ[ée](?:e)?|g[ée]rant(?:e)?|chief|partner|director|dentiste|chirurgien(?:ne)?|docteur(?:e)?|dr|m[ée]decin|avocat(?:e)?|notaire|comptable|gestionnaire|administrat(?:eur|rice)|denturologiste|hygi[ée]niste|assistante?|r[ée]ceptionniste)$/i,
      "",
    )
    .trim();
}

export function isValidPersonName(name: string): boolean {
  if (!name || name.length < 3 || name.length > 50) return false;
  if (isInstitutionalName(name)) return true;
  const clean = cleanPersonName(name);
  const parts = clean.split(/\s+/);
  if (parts.length < 2 || parts.length > 4) return false;
  if (parts.some((p) => NON_NAME_WORDS.has(p.toLowerCase()))) {
    return false;
  }
  for (const p of parts) {
    if (!/^[A-ZÀ-Ý](\.|[a-zà-ÿ'’-]+)$/.test(p)) return false;
  }
  return true;
}

/** Heuristic executive extraction: "Jean Tremblay, Président" / "Président : Jean Tremblay" / Multi-line Cards. */
function collectPeople(text: string): { name: string; title: string; email?: string }[] {
  const out: { name: string; title: string; email?: string }[] = [];
  const seen = new Set<string>();
  const NAME = "([A-ZÀ-Ý][a-zà-ÿ'’-]+(?:[ \\t]+[A-ZÀ-Ý][a-zà-ÿ'’-]+){1,2})";

  // 1. Inline patterns
  const patterns = [
    new RegExp(`${NAME}[ \\t]*[,–—-]\\s*(${TITLE_WORDS})`, "gui"),
    new RegExp(`(${TITLE_WORDS})\\s*[:,–—-][ \\t]*${NAME}`, "gui"),
  ];
  for (const [i, re] of patterns.entries()) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) && out.length < 30) {
      const rawName = (i === 0 ? m[1] : m[2])?.trim();
      const title = (i === 0 ? m[2] : m[1])?.trim();
      if (!rawName || !title) continue;
      const cleanName = cleanPersonName(rawName);
      if (isValidPersonName(cleanName)) {
        const norm = cleanName.toLowerCase();
        if (!seen.has(norm)) {
          seen.add(norm);
          out.push({ name: cleanName, title });
        }
      }
    }
  }

  // Narrative sentence extraction (e.g. "Founded by President and Owner Kevin Lachance", "Fondé par Christian Rock")
  const TITLE_SINGLE =
    "(?:Président(?:e)?|Vice[- ]Président(?:e)?|Direct(?:eur|rice)|Propriétaire|Fondat(?:eur|rice)|" +
    "Associé(?:e)?|Gérant(?:e)?|Administrat(?:eur|rice)|DG|PDG|Chief Executive Officer|CEO|CFO|COO|" +
    "CTO|CMO|CRO|President|Owner|Founder|General Manager|Managing Director|Partner|Executive Director|" +
    "Director|VP|Vice[- ]President|Dentiste|Chirurgien(?:ne)?|Docteur(?:e)?|Dre?|Médecin|Avocat(?:e)?|Notaire)";

  const patNarrativeEn = new RegExp(
    `\\b(${TITLE_SINGLE}(?:\\s*(?:and|&|et)\\s*${TITLE_SINGLE})?)\\s+([A-ZÀ-Ý][a-zà-ÿ'’-]+(?:\\s+[A-ZÀ-Ý][a-zà-ÿ'’-]+){1,2})\\b`,
    "gui"
  );
  let mEn: RegExpExecArray | null;
  while ((mEn = patNarrativeEn.exec(text)) && out.length < 30) {
    const rawTitle = mEn[1]?.trim() || "Executive";
    const rawName = mEn[2]?.trim();
    if (!rawName) continue;
    const cleanName = cleanPersonName(rawName);
    if (isValidPersonName(cleanName)) {
      const norm = cleanName.toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push({ name: cleanName, title: rawTitle });
      }
    }
  }

  const patNarrativeFr = new RegExp(
    `\\b(?:fondé|fondée|créé|créée|dirigé|dirigée)\\s+par\\s+(?:(?:l[ea]|notre)\\s+)?(${TITLE_SINGLE}\\s+)?([A-ZÀ-Ý][a-zà-ÿ'’-]+(?:\\s+[A-ZÀ-Ý][a-zà-ÿ'’-]+){1,2})\\b`,
    "gui"
  );
  let mFr: RegExpExecArray | null;
  while ((mFr = patNarrativeFr.exec(text)) && out.length < 30) {
    const rawTitle = mFr[1]?.trim() || "Fondateur / Dirigeant";
    const rawName = mFr[2]?.trim();
    if (!rawName) continue;
    const cleanName = cleanPersonName(rawName);
    if (isValidPersonName(cleanName)) {
      const norm = cleanName.toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push({ name: cleanName, title: rawTitle });
      }
    }
  }

  // 2. Multi-line card pattern (Name on line N, Title on line N+1..N+5, OR Title on line N, Name on line N+1..N+4)
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const titleSubRe = new RegExp(`\\b(${TITLE_WORDS})\\b`, "i");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const rawName = line.replace(/^#+\s*/, "").replace(/^\[([^\]]+)\].*$/, "$1").trim();
    const cleanName = cleanPersonName(rawName);

    // Case A: Name on line i, Title on line i+1..i+5
    if (isValidPersonName(cleanName)) {
      const norm = cleanName.toLowerCase();
      if (!seen.has(norm)) {
        let matchedTitle: string | null = null;
        let matchedEmail: string | null = null;
        for (let offset = 1; offset <= 5 && i + offset < lines.length; offset++) {
          const candLine = lines[i + offset]!;
          if (candLine.length <= 80) {
            const mT = candLine.match(titleSubRe);
            if (mT && !matchedTitle) matchedTitle = mT[0].trim();
          }
          const mE = candLine.match(/(?:mailto:)?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i);
          if (mE && !matchedEmail) matchedEmail = mE[1]!.toLowerCase();
          const candClean = cleanPersonName(candLine.replace(/^#+\s*/, "").trim());
          if (isValidPersonName(candClean) && candClean.toLowerCase() !== norm) break;
        }

        if (!matchedTitle && line.length <= 80) {
          const mSame = line.match(titleSubRe);
          if (mSame) matchedTitle = mSame[0].trim();
        }

        if (matchedTitle && out.length < 30) {
          seen.add(norm);
          const item: { name: string; title: string; email?: string } = { name: cleanName, title: matchedTitle };
          if (matchedEmail) item.email = matchedEmail;
          out.push(item);
        }
      }
    }

    // Case B: Title on line i, Name on line i+1..i+4 (e.g. "Président \n Christian Rock")
    const titleOnlyMatch = line.match(new RegExp(`^\\s*(${TITLE_WORDS})\\s*$`, "i"));
    if (titleOnlyMatch) {
      const foundTitle = titleOnlyMatch[1]!.trim();
      for (let offset = 1; offset <= 4 && i + offset < lines.length; offset++) {
        const nextLine = lines[i + offset]!;
        const candRaw = nextLine.replace(/^#+\s*/, "").replace(/^\[([^\]]+)\].*$/, "$1").trim();
        const candClean = cleanPersonName(candRaw);
        if (isValidPersonName(candClean)) {
          const norm = candClean.toLowerCase();
          if (!seen.has(norm) && out.length < 30) {
            seen.add(norm);
            let matchedEmail: string | null = null;
            for (let subOffset = 1; subOffset <= 3 && i + offset + subOffset < lines.length; subOffset++) {
              const subLine = lines[i + offset + subOffset]!;
              const mE = subLine.match(/(?:mailto:)?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i);
              if (mE) {
                matchedEmail = mE[1]!.toLowerCase();
                break;
              }
            }
            out.push({ name: candClean, title: foundTitle, ...(matchedEmail ? { email: matchedEmail } : {}) });
          }
          break;
        }
      }
    }
  }

  return out;
}

const CONTACT_HINT =
  /(contact|nous-joindre|nous_joindre|joindre|coordonnees|coordonn[ée]es|a-propos|apropos|about|equipe|[ée]quipe|team|direction|notre-entreprise|staff|leadership|management|people|ppl|nos-gens|gens|board|administrateurs|directors|executives|partners|associates|conseil|administration|gouvernance|dentiste|docteur|chirurgien|avocat|notaire|medecin|m[ée]decin|gestion|membres|owner|founder|president|presidence|qui-sommes-nous|quisommesnous|services|practitioner|dr-|doctor|bio|profile)/i;

function slugToken(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function normalizeName(name: string) {
  const parts = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z\s-]/g, "")
    .split(/[\s-]+/)
    .filter(Boolean);
  return { first: parts[0] ?? "", last: parts[parts.length - 1] ?? "" };
}

/**
 * The shapes the Python worker's old permutator produced. Used only to
 * recognise and discard such guesses — never to create candidates.
 */
function workerPermutations(personName: string, domain: string): string[] {
  const parts = personName
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/\s+/)
    .map((p) => p.replace(/[^a-z]/g, ""))
    .filter((p) => p.length >= 2);
  const d = domain.toLowerCase();
  if (parts.length === 0) return [];
  if (parts.length < 2) return [`${parts[0]}@${d}`];
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  return [
    `${first}.${last}@${d}`,
    `${first[0]}.${last}@${d}`,
    `${first[0]}${last}@${d}`,
    `${first}@${d}`,
    `${last}@${d}`,
    `${first}${last}@${d}`,
    `${first}_${last}@${d}`,
  ];
}

/**
 * first.last@ / flast@ / first@ shapes for a name. Kept for reference only:
 * the pipeline no longer generates candidate addresses from names.
 */
export function emailPatterns(personName: string, domain: string): string[] {
  const { first, last } = normalizeName(personName);
  if (!first || !last || first === last) return [];
  return [
    `${first}.${last}@${domain}`,
    `${first[0]}${last}@${domain}`,
    `${first[0]}.${last}@${domain}`,
    `${first}@${domain}`,
    `${last}.${first}@${domain}`,
    `${first}${last}@${domain}`,
  ];
}

/** Something on the page that only this company has: its phone, postal code or city. */
function pageShowsCompany(
  html: string,
  anchor: { phone?: string | null; postal?: string | null; city?: string | null; name?: string | null },
): boolean {
  const text = stripHtml(html).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  // the title, not the text: contractors list "Hotel de ville de ..." among their projects
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const companyName = (anchor.name ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const townRe = /\b(?:township of|municipalite (?:de|d'|du)|ville de|city of|town of|canton de)\b/;
  if (townRe.test(title) && !townRe.test(companyName)) return false;
  if (/suspected phishing|deceptive site ahead/.test(text)) return false;
  const nameWords = (anchor.name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);
  if (nameWords.length && !nameWords.some((w) => text.includes(w))) return false;
  const digits = text.replace(/\D/g, "");
  const phone = (anchor.phone ?? "").replace(/\D/g, "").slice(-10);
  const postal = (anchor.postal ?? "").replace(/\s+/g, "").toLowerCase();
  const cityWords = (anchor.city ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 4 && w !== "saint" && w !== "sainte" && w !== "quebec");
  let checked = false;
  if (phone.length === 10) {
    checked = true;
    if (digits.includes(phone) || digits.includes(phone.slice(3))) return true;
  }
  if (/^[a-z]\d[a-z]\d[a-z]\d$/.test(postal)) {
    checked = true;
    if (text.replace(/\s+/g, "").includes(postal)) return true;
  }
  if (cityWords.length) {
    checked = true;
    if (cityWords.some((w) => new RegExp(`\\b${w}\\b`).test(text))) return true;
  }
  return !checked;
}

async function probeDomainGuess(
  token: string,
  anchor: { phone?: string | null; postal?: string | null; city?: string | null; name?: string | null } = {},
  skip: Set<string> = new Set(),
): Promise<string | null> {
  if (token.length < 4) return null;
  const tlds = [".com", ".ca", ".qc.ca", ".net"];
  for (const tld of tlds) {
    const host = `${token}${tld}`;
    if (skip.has(host)) continue;
    try {
      const res = await fetch(`https://${host}`, {
        signal: AbortSignal.timeout(4000),
        headers: { "user-agent": UA },
      });
      if (!res.ok) continue;
      // a guess that redirects to another business, or never names the company / its city, is not its site
      const landed = hostOf(res.url) ?? host;
      if (landed !== host && !landed.endsWith(`.${host}`) && !landed.includes(token.slice(0, 5))) continue;
      const html = await res.text().catch(() => "");
      if (html && pageShowsCompany(html.slice(0, 400_000), anchor)) return host;
    } catch {
      // try next
    }
  }
  return null;
}

async function fetchSitemapPages(origin: string): Promise<string[]> {
  const xml = await safeFetch(`${origin}/sitemap.xml`, 6000);
  if (!xml) return [];
  const urls = Array.from(xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)).map((m) => m[1]!);
  return urls.filter((u) => CONTACT_HINT.test(u)).slice(0, 4);
}

/**
 * Accepts only real profile/company URLs — bare `facebook.com`, login pages and
 * share links are useless as a "source", so they are rejected outright.
 */
function isSocialProfileUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.replace(/^www\./, "").replace(/^m\.|^mbasic\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  if (!path || path === "/") return false;
  const junk =
    /^\/(login|recover|sharer|share|help|policies|privacy|terms|legal|business|marketplace|watch|pages\/create|signup|reg|dialog|tr|plugins|feed|search|hashtag|events|groups\/discover|directory|company-beta|pulse|jobs|learning|checkpoint)/i;
  if (junk.test(path)) return false;
  if (host === "facebook.com" && /^\/(profile\.php|people|pages|[^/]+)/i.test(path)) return true;
  if (host === "linkedin.com" && /^\/(company|in|school|showcase)\/[^/]+/i.test(path)) return true;
  if (
    host === "instagram.com" &&
    /^\/[a-zA-Z0-9._]+$/i.test(path) &&
    !/^\/(about|developer|legal|explore|accounts|reels|stories|p|tv)/i.test(path)
  )
    return true;
  return false;
}

async function findSocials(clean: string, city: string | null) {
  const where = city ? ` ${city}` : " Québec";
  const [li, fb, ig] = await Promise.all([
    webSearch(`"${clean}"${where} site:linkedin.com/company`),
    webSearch(`"${clean}"${where} site:facebook.com`),
    webSearch(`"${clean}"${where} site:instagram.com`),
  ]);
  const pick = (links: string[], host: string) =>
    links.find((l) => (hostOf(l) ?? "").endsWith(host) && isSocialProfileUrl(l)) ?? null;
  return {
    linkedin: pick(li.links, "linkedin.com"),
    facebook: pick(fb.links, "facebook.com"),
    instagram: pick(ig.links, "instagram.com"),
    snippets: [...li.snippets, ...fb.snippets, ...ig.snippets],
  };
}

// ---------------------------------------------------------------------------
// Public company-registry mirrors. These republish the official Registraire
// des entreprises du Québec data (legal address, status, officers) and are
// plain HTML, so they can be fetched and parsed directly.
// ---------------------------------------------------------------------------
const REGISTRY_HOSTS = [
  "can1business.com",
  "opengovca.com",
  "b2bhint.com",
  "opencorporates.com",
  "quebeccompanies.com",
  "canadacompanyregistry.com",
  "companiesincanada.ca",
  "bizapedia.com",
  "ic.gc.ca",
  "canadabusiness.ca",
  "ourbis.ca",
];

const CA_ADDRESS_RE =
  /\d{1,6}[\w-]*\s+[^,;|<>\n]{3,60},\s*[^,;|<>\n]{2,40}(?:,\s*(?:QC|Qu[ée]bec)[^,;|<>\n]{0,20})?,?\s*[A-Z]\d[A-Z]\s?\d[A-Z]\d/gi;
const POSTAL_RE = /[A-Z]\d[A-Z]\s?\d[A-Z]\d/i;

function extractAddress(text: string, postalHint: string | null): string | null {
  const matches = Array.from(text.matchAll(CA_ADDRESS_RE)).map((m) =>
    m[0].replace(/\s+/g, " ").trim(),
  );
  if (matches.length === 0) return null;
  if (postalHint) {
    const p = postalHint.replace(/\s+/g, "").toUpperCase();
    const hit = matches.find((a) => a.replace(/\s+/g, "").toUpperCase().includes(p));
    if (hit) return hit.slice(0, 200);
  }
  return matches[0]!.slice(0, 200);
}

/** Looks the company up on public registry mirrors (by NEQ first, then name). */
async function registryLookup(
  clean: string,
  neq: string | null,
  city: string | null,
  postal: string | null,
): Promise<{
  url: string | null;
  name: string | null;
  address: string | null;
  phones: string[];
  emails: string[];
  people: { name: string; title: string; email?: string | null; phone?: string | null }[];
  status: string | null;
  statusVotes: StatusVote[];
  statusSources: string[];
  statusConfirmations: number;
  texts: string[];
}> {
  const out = {
    url: null as string | null,
    status: null as string | null,
    statusVotes: [] as StatusVote[],
    statusSources: [] as string[],
    statusConfirmations: 0,
    name: null as string | null,
    address: null as string | null,
    phones: [] as string[],
    emails: [] as string[],
    people: [] as { name: string; title: string }[],
    texts: [] as string[],
  };

  const queries = [
    neq ? `"${neq}" site:can1business.com` : null,
    neq ? `"${neq}" b2bhint OR opencorporates OR registre` : null,
    `"${clean}" site:can1business.com`,
    neq ? `"${neq}" adresse entreprise Québec` : null,
    `"${clean}"${city ? ` ${city}` : ""} NEQ registre entreprises adresse`,
  ].filter((q): q is string => Boolean(q));

  const results = await Promise.all(queries.map((q) => webSearch(q)));
  const links = Array.from(new Set(results.flatMap((r) => r.links)));
  out.texts.push(...results.flatMap((r) => r.snippets));

  const registryLinks = links
    .filter((l) => REGISTRY_HOSTS.some((h) => (hostOf(l) ?? "").endsWith(h)))
    .slice(0, 4);

  const pages = await Promise.all(registryLinks.map((u) => safeFetch(u, 9000)));
  pages.forEach((html, i) => {
    if (!html) return;
    const url = registryLinks[i]!;
    const text = stripHtml(html);
    // Search engines sometimes fabricate plausible registry slugs or return a
    // different company. Never expose a registry reference unless the fetched
    // page itself contains this company/NEQ and Canadian evidence.
    if (!evidenceMatchesCompany(text, clean, neq) || !isCanadianEvidence(text, url)) return;
    out.url ??= url;
    out.texts.push(text.slice(0, 12_000));
    out.address ??= extractAddress(text, postal);
    // One vote per registry host — never a verdict from a single loose word.
    out.statusVotes.push(...collectStatusVotes(text, hostOf(url) ?? url));
    out.phones.push(...collectPhones(text));
    out.emails.push(...collectEmails(text, null));
    out.people.push(...collectPeople(text));
    const title = html.match(/<title>([\s\S]{3,140}?)<\/title>/i)?.[1];
    if (title && !out.name) out.name = stripHtml(title).split("·")[0]!.trim().slice(0, 120);
  });

  // Registry mirrors are often rate-limited; search snippets can still carry an
  // explicit "Status: …" field, but only labeled hits from them are trusted.
  if (out.statusVotes.length === 0) {
    const snippetVotes = results
      .flatMap((r) => r.snippets)
      .flatMap((s) => collectStatusVotes(s, "search-snippet"))
      .filter((v) => v.labeled);
    out.statusVotes.push(...snippetVotes);
  }

  const resolved = resolveStatus(out.statusVotes);
  out.status = resolved.status;
  out.statusSources = resolved.sources;
  out.statusConfirmations = resolved.confirmations;

  return out;
}


/** Business directories: phone books and local listings (non-AI, public HTML). */
async function directoryLookup(clean: string, city: string | null) {
  const where = city ? ` ${city}` : " Québec";
  const results = await Promise.all([
    webSearch(`"${clean}"${where} site:pagesjaunes.ca OR site:yellowpages.ca`),
    webSearch(`"${clean}"${where} téléphone adresse courriel`),
  ]);
  const links = Array.from(new Set(results.flatMap((r) => r.links)))
    .filter((l) => /pagesjaunes|yellowpages|canada411|yelp|cylex|goldbook|411/.test(hostOf(l) ?? ""))
    .slice(0, 3);
  const pages = await Promise.all(links.map((u) => safeFetch(u, 8000)));
  const texts = [
    ...results.flatMap((r) => r.snippets),
    ...pages.filter(Boolean).map((p) => stripHtml(p!).slice(0, 8000)),
  ];
  return { texts, pages: pages.filter(Boolean).length };
}

/**
 * Runs a bounded OSINT pass across the open web, social profiles and the
 * company's own site, and returns every raw signal it can extract.
 */
export async function gatherEvidence(
  company: {
    company_name: string;
    clean_name: string;
    city: string | null;
    neq: string | null;
    postal_code?: string | null | undefined;
    address?: string | null | undefined;
    /** REQ economic activity description, e.g. "Fourniture de services informatiques". */
    activity?: string | null | undefined;
    /** Active trade names / DBA from REQ, e.g. ["NETTOYEUR INDUSTRIEL PRO/MAX"]. */
    trade_names?: string[] | undefined;
    /** What the uploaded file already says about the contact and the website. */
    known_contact?: { name: string | null; title: string | null; website: string | null; phone?: string | null } | undefined;
  },
  options: OsintOptions = {},
): Promise<Evidence> {
  const opt: Required<Omit<OsintOptions, "keywords" | "region" | "customSites" | "signal" | "deadlineAt" | "creditSaver">> & {
    keywords: string;
    region: string;
    customSites: string[];
  } = {
    web: options.web !== false,
    linkedin: options.linkedin !== false,
    facebook: options.facebook !== false,
    domainGuess: options.domainGuess !== false,
    deepCrawl: options.deepCrawl !== false,
    serper: options.serper !== false,
    patternEmails: options.patternEmails !== false,
    registry: options.registry !== false,
    directories: options.directories !== false,
    keywords: options.keywords?.trim() ?? "",
    region: options.region?.trim() || "Canada",
    countryLock: options.countryLock !== false,
    customSites: (options.customSites ?? [])
      .map((sIn) => sIn.trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase())
      .filter(Boolean)
      .slice(0, 12),
    allowGenericEmail: options.allowGenericEmail !== false,
    institutionalFallback: options.institutionalFallback === true,
  };

  const trail: string[] = [];
  const sourceUrls: string[] = [];
  const region = opt.region;

  // ---- Stage 0: hand the whole context to the local OSINT toolchain ----
  const tool = await workerOsint({
    company_name: company.company_name,
    neq: company.neq,
    city: company.city,
    postal_code: company.postal_code ?? null,
    address: company.address ?? null,
    region,
    keywords: opt.keywords,
    sites: opt.customSites,
    activity: company.activity ?? null,
    trade_names: company.trade_names ?? [],
    institutional_fallback: options.institutionalFallback === true,
    contact_name: company.known_contact?.name ?? null,
    contact_title: company.known_contact?.title ?? null,
    contact_phone: company.known_contact?.phone ?? null,
    domain: company.known_contact?.website ?? null,
    // leave ~70 s after the worker for checks, AI and saving
    ...(options.deadlineAt ? { time_budget_s: Math.max(30, Math.round((options.deadlineAt - Date.now()) / 1000) - 70) } : {}),
    sources: {
      linkedin: opt.linkedin !== false,
      facebook: opt.facebook !== false,
      instagram: opt.facebook !== false,
      registry: opt.registry !== false,
      directories: opt.directories !== false,
      domain_guess: opt.domainGuess !== false,
      deep_crawl: opt.deepCrawl !== false,
      serper: opt.serper !== false,
      credit_saver: options.creditSaver === true,
    },
  }, options.signal);
  if (tool) {
    trail.push(
      `osint worker: ${tool.emails.length} emails, ${tool.phones.length} phones, ${tool.people.length} people${tool.domain ? `, domain ${tool.domain}` : ""}`,
    );
    for (const t of tool.trail) trail.push(`worker: ${t}`);
    if (tool.searchSummary && !tool.trail.includes(tool.searchSummary)) trail.push(`worker: ${tool.searchSummary}`);
    // Include raw execution sources for detailed provenance
    if (tool.rawExecutionSources && tool.rawExecutionSources.length > 0) {
      for (const src of tool.rawExecutionSources.slice(0, 10)) {
        const url = src.url ?? "unknown";
        const type = src.selector ?? "general";
        const points = (src.extraction_points ?? []).join(", ") || "general";
        trail.push(`[RAW SOURCE] ${url} | Type: ${type} | Points: ${points}`);
      }
    }
  }

  const where = `${company.city ? ` ${company.city}` : ""} ${region}`;
  const kw = opt.keywords ? ` ${opt.keywords}` : "";
  const queries = [
    `"${company.clean_name}"${where} contact courriel${kw}`,
    `${company.clean_name}${where} site officiel${kw}`,
    `"${company.clean_name}" (président OR propriétaire OR directeur) courriel`,
    `"${company.clean_name}" ${company.city ?? ""} (maps OR adresse OR contact)`,
    `"${company.clean_name}" site:facebook.com`,
    `"${company.clean_name}" site:instagram.com`,
  ];
  if (company.neq) queries.push(`"${company.neq}" ${company.clean_name}`);
  if (company.known_contact?.name) queries.push(`"${company.known_contact.name}" "${company.clean_name}" courriel`);
  if (company.address) {
    queries.push(`"${company.address}" ${company.city ?? ""} contact courriel`);
    queries.push(`"${company.address}" "${company.postal_code ?? ""}"`);
  }

  // These queries go to the free engines only. When Serper already answered with links
  // for this company (worker summary "serper: N searches, M links", M > 0), they are
  // skipped: Serper works, so the free engines are not needed. Otherwise they run as before.
  // The Apify runner reports "apify: N searches, M links" the same way.
  const googleAnswer = /(serper|apify): \d+ searches, (\d+) links/.exec(tool?.searchSummary ?? "");
  const googleEngine = googleAnswer?.[1] === "apify" ? "Apify" : "Serper";
  const serperLinks = Number(googleAnswer?.[2] ?? 0);
  const freeSearch = opt.web && !(serperLinks > 0);
  const results = freeSearch ? await Promise.all(queries.map((q) => webSearch(q))) : [];
  const links = Array.from(new Set(results.flatMap((r) => r.links)));
  const snippets = results.flatMap((r) => r.snippets);
  if (freeSearch) trail.push(`web search: ${links.length} links, ${snippets.length} snippets`);
  else if (opt.web) trail.push(`web search: free engines skipped (${googleEngine} answered with ${serperLinks} links)`);

  // ---- Registry mirrors (official address, officers, legal name) ----
  let address: string | null = null;
  let registryUrl: string | null = null;
  let registryName: string | null = null;
  let companyStatus: string | null = null;
  let statusSources: string[] = [];
  let statusConfirmations = 0;
  let statusVotes: StatusVote[] = [];
  const registryTexts: string[] = [];
  const registryPeople: { name: string; title: string }[] = [];
  if (opt.registry) {
    try {
      const reg = await registryLookup(
        company.clean_name,
        company.neq,
        company.city,
        company.postal_code ?? null,
      );
      address = reg.address;
      companyStatus = reg.status;
      statusSources = reg.statusSources;
      statusConfirmations = reg.statusConfirmations;
      statusVotes = reg.statusVotes;
      registryUrl = reg.url;
      registryName = reg.name;
      if (reg.url) sourceUrls.push(reg.url);
      registryTexts.push(...reg.texts);
      registryPeople.push(...reg.people);
      trail.push(
        `registry: ${reg.url ? new URL(reg.url).hostname : "no page"}${reg.address ? " + address" : ""}${
          reg.status
            ? ` + status ${reg.status} (${reg.statusConfirmations} source${reg.statusConfirmations === 1 ? "" : "s"}: ${reg.statusSources.join(", ")})`
            : reg.statusVotes.length
              ? " + status unconfirmed (single weak mention, ignored)"
              : ""
        }`,
      );
    } catch {

      /* best effort */
    }
  }

  // ---- Business directories (phones, addresses, sometimes emails) ----
  const directoryTexts: string[] = [];
  if (opt.directories) {
    try {
      const dir = await directoryLookup(company.clean_name, company.city);
      directoryTexts.push(...dir.texts);
      trail.push(`directories: ${dir.pages} pages`);
    } catch {
      /* best effort */
    }
  }

  // ---- User-specified sites: searched with site: and crawled thoroughly ----
  const customTexts: string[] = [];
  const customLinks: string[] = [];
  if (opt.customSites.length > 0) {
    try {
      const perSite = await Promise.all(
        opt.customSites.map(async (site) => {
          const res = await webSearch(
            `site:${site} "${company.clean_name}"${company.neq ? ` OR "${company.neq}"` : ""}`,
          );
          const hits = res.links.filter((l) => (hostOf(l) ?? "").endsWith(site)).slice(0, 3);
          const pages = await Promise.all(hits.map((u) => safeFetch(u, 9000)));
          return {
            links: hits,
            texts: [
              ...res.snippets,
              ...pages.filter(Boolean).map((h) => stripHtml(h!).slice(0, 12_000)),
              ...pages.filter(Boolean).map((h) => (h!.match(/mailto:[^"'>\s]+/gi) ?? []).join(" ")),
            ],
          };
        }),
      );
      for (const r of perSite) {
        customTexts.push(...r.texts);
        customLinks.push(...r.links);
        sourceUrls.push(...r.links);
      }
      trail.push(`custom sites: ${opt.customSites.length} targeted, ${customLinks.length} pages`);
    } catch {
      /* best effort */
    }
  }

  const workerSocials = tool?.socials ?? {};
  const socials: {
    linkedin: string | null;
    facebook: string | null;
    instagram?: string | null;
    google_maps?: string | null;
    [key: string]: string | null | undefined;
  } = {
    linkedin:
      workerSocials["linkedin.com"] ??
      links.find((l) => (hostOf(l) ?? "").endsWith("linkedin.com") && isSocialProfileUrl(l)) ??
      null,
    facebook:
      workerSocials["facebook.com"] ??
      links.find((l) => (hostOf(l) ?? "").endsWith("facebook.com") && isSocialProfileUrl(l)) ??
      null,
    instagram:
      workerSocials["instagram.com"] ??
      links.find((l) => (hostOf(l) ?? "").endsWith("instagram.com") && isSocialProfileUrl(l)) ??
      null,
    google_maps:
      workerSocials["maps.google.com"] ??
      workerSocials["google_maps"] ??
      links.find((l) => (hostOf(l) ?? "").includes("google.") && (l.includes("/maps") || l.includes("maps/"))) ??
      null,
    ...workerSocials,
  };
  const texts: string[] = [
    ...(tool?.texts ?? []),
    ...(tool ? [tool.emails.join(" "), tool.phones.join(" ")] : []),
    ...snippets,
    ...registryTexts,
    ...directoryTexts,
    ...customTexts,
  ];

  if (opt.linkedin || opt.facebook) {
    const found = await findSocials(company.clean_name, company.city);
    if (opt.linkedin) socials.linkedin ??= found.linkedin;
    if (opt.facebook) socials.facebook ??= found.facebook;
    socials.instagram ??= found.instagram;
    texts.push(...found.snippets);
    trail.push(
      `social: linkedin=${socials.linkedin ? "found" : "none"} facebook=${socials.facebook ? "found" : "none"} instagram=${socials.instagram ? "found" : "none"} maps=${socials.google_maps ? "found" : "none"}`,
    );
  }

  // Public social pages: LinkedIn/Facebook/Instagram often expose the website + an email
  // in their public meta description even when the full page needs a login.
  let pagesScraped = 0;
  const socialUrls = [
    opt.linkedin ? socials.linkedin : null,
    opt.facebook ? socials.facebook?.replace("www.facebook.com", "mbasic.facebook.com") ?? null : null,
    opt.facebook && socials.facebook ? `${socials.facebook.replace(/\/$/, "")}/about` : null,
    socials.instagram ?? null,
  ].filter((u): u is string => Boolean(u));
  const socialPages = await Promise.all(socialUrls.map((u) => safeFetch(u, 7000)));
  for (const [i, page] of socialPages.entries()) {
    if (!page) continue;
    const url = socialUrls[i]!;
    const text = stripHtml(page);
    if (!evidenceMatchesCompany(text, company.clean_name, company.neq) || !isCanadianEvidence(text, url)) {
      if (url.includes("facebook.com")) socials.facebook = null;
      if (url.includes("linkedin.com")) socials.linkedin = null;
      if (url.includes("instagram.com")) socials.instagram = null;
      trail.push(`social rejected (company/Canada mismatch): ${url}`);
      continue;
    }
    sourceUrls.push(url);
    pagesScraped++;
    texts.push(text.slice(0, 6000));
    texts.push((page.match(/mailto:[^"'>\s]+/gi) ?? []).join(" "));
  }

  // ---- Pick the most likely official site ----
  const token = slugToken(company.clean_name);
  const candidates = links.filter(
    (l) => isUsableHost(hostOf(l)) && inRegion(hostOf(l), opt.countryLock !== false),
  );
  candidates.sort((a, b) => {
    const s = (u: string) => {
      const host = hostOf(u) ?? "";
      const base = slugToken(host.split(".")[0] ?? "");
      let score = 0;
      if (token && base && (token.startsWith(base) || base.startsWith(token.slice(0, 6)))) score -= 6;
      if (token && base && token.includes(base) && base.length > 4) score -= 3;
      if (/\.(ca|com)$/.test(host)) score -= 1;
      return score;
    };
    return s(a) - s(b);
  });

  // Only accept a site whose hostname actually resembles the company name —
  // otherwise we would "enrich" a company with a random directory or portal.
  let candidate = candidates.find((l) => nameMatchesHost(token, hostOf(l) ?? "", company.clean_name)) ?? null;
  let domain = candidate ? hostOf(candidate) : null;
  if (tool?.domain) {
    const workerDomain = tool.domain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
    const workerConfirmed = Boolean(
      (tool.people && tool.people.length > 0) ||
      (tool.emails && tool.emails.length > 0) ||
      (tool.phones && tool.phones.length > 0) ||
      nameMatchesHost(token, workerDomain, company.clean_name)
    );
    if ((workerConfirmed || !domain) && inRegion(workerDomain, opt.countryLock !== false)) {
      domain = workerDomain;
      candidate = `https://${domain}`;
      trail.push(`validated domain from worker: ${domain}`);
    } else if (!domain) {
      trail.push(`worker domain rejected (company/region mismatch): ${workerDomain}`);
    }
  }

  if (!domain && opt.domainGuess) {
    // Guesses the worker already opened and turned down are not taken back here.
    const workerSkipped = new Set<string>();
    for (const line of tool?.fullLog ?? []) {
      const m = /Guessed domain (\S+) skipped/.exec(line);
      if (m) workerSkipped.add(m[1]!.toLowerCase());
    }
    const guessed = await probeDomainGuess(
      token,
      { phone: company.known_contact?.phone ?? null, postal: company.postal_code ?? null, city: company.city, name: company.clean_name },
      workerSkipped,
    );
    if (guessed) {
      domain = guessed;
      candidate = `https://${guessed}`;
      trail.push(`domain guess: ${guessed}`);
    }
  }

  if (candidate && domain) {
    trail.push(`site: ${domain}`);
    const origin = new URL(candidate).origin;
    const home = await safeFetch(candidate);
    const internal = new Set<string>();

    if (home) {
      // --- Foreign lookalike guard: reject domain whose homepage shows
      // foreign location markers (France, Belgium, etc.) without Canadian evidence ---
      const homeText = stripHtml(home).slice(0, 10_000);
      if (FOREIGN_LOCATION_MARKER.test(homeText) && !CANADA_MARKER.test(homeText)) {
        trail.push(`domain ${domain} rejected (foreign location on homepage, no Canadian evidence)`);
        domain = null;
        candidate = null;
      } else {
        pagesScraped++;
        sourceUrls.push(candidate);
        texts.push(homeText);
        texts.push((home.match(/mailto:[^"'>\s]+/gi) ?? []).join(" "));

        const priorityInternal: string[] = [];
        const generalInternal: string[] = [];
        for (const m of home.matchAll(/<a\s+[^>]*href=["']([^"'#\s>]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
          const href = m[1]!.replace(/&amp;/g, "&");
          if (STATIC_ASSET_EXT.test(href)) continue;
          const anchorText = m[2]!.replace(/<[^>]+>/g, " ").trim();
          try {
            const abs = new URL(href, candidate).toString();
            if (hostOf(abs) === domain) {
              if (CONTACT_HINT.test(href) || CONTACT_HINT.test(anchorText)) {
                if (!priorityInternal.includes(abs)) priorityInternal.push(abs);
              } else {
                if (!generalInternal.includes(abs)) generalInternal.push(abs);
              }
            }
          } catch {
            /* ignore */
          }
        }
        for (const m of home.matchAll(/href\s*=\s*["']([^"'#\s>]+)["']/gi)) {
          const href = m[1]!.replace(/&amp;/g, "&");
          if (STATIC_ASSET_EXT.test(href)) continue;
          try {
            const abs = new URL(href, candidate).toString();
            if (hostOf(abs) === domain && !priorityInternal.includes(abs) && !generalInternal.includes(abs)) {
              if (CONTACT_HINT.test(href)) {
                priorityInternal.push(abs);
              } else {
                generalInternal.push(abs);
              }
            }
          } catch {
            /* ignore */
          }
        }
        for (const u of priorityInternal) internal.add(u);
        for (const u of generalInternal) internal.add(u);
      }
    }

    if (domain && opt.deepCrawl) {
      for (const u of await fetchSitemapPages(origin)) internal.add(u);
    }

    if (domain) {
      const urls = Array.from(internal)
        .sort((a, b) => {
          const aHasPeople = /(people|ppl|leadership|team|equipe|direction|board|directors|executives|conseil|administration|gouvernance|staff|dentiste|docteur|dr-)/i.test(a);
          const bHasPeople = /(people|ppl|leadership|team|equipe|direction|board|directors|executives|conseil|administration|gouvernance|staff|dentiste|docteur|dr-)/i.test(b);
          const aHasContact = /(contact|joindre|coordonnees|a-propos|propos|about)/i.test(a);
          const bHasContact = /(contact|joindre|coordonnees|a-propos|propos|about)/i.test(b);
          if (aHasPeople && !bHasPeople) return -1;
          if (!aHasPeople && bHasPeople) return 1;
          if (aHasContact && !bHasContact) return -1;
          if (!aHasContact && bHasContact) return 1;
          return 0;
        })
        .slice(0, 35);
      const pages = await Promise.all(urls.map((u) => safeFetch(u, 7000)));
      pages.forEach((page, i) => {
        if (page && page.length >= 200 && urls[i]) sourceUrls.push(urls[i]!);
      });
      const secondaryUrls: string[] = [];
      for (const [i, page] of pages.entries()) {
        if (!page) continue;
        pagesScraped++;
        texts.push(stripHtml(page).slice(0, 10_000));
        texts.push((page.match(/mailto:[^"'>\s]+/gi) ?? []).join(" "));

        // Recursive internal link discovery on crawled pages (e.g. /staff/dr-...)
        const pageUrl = urls[i] ?? candidate ?? `https://${domain}`;
        for (const m of page.matchAll(/<a\s+[^>]*href=["']([^"'#\s>]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
          const href = m[1]!.replace(/&amp;/g, "&");
          if (STATIC_ASSET_EXT.test(href)) continue;
          const anchorText = m[2]!.replace(/<[^>]+>/g, " ").trim();
          if (!CONTACT_HINT.test(href) && !CONTACT_HINT.test(anchorText)) continue;
          try {
            const abs = new URL(href, pageUrl).toString();
            if (hostOf(abs) === domain && !internal.has(abs) && !secondaryUrls.includes(abs)) {
              secondaryUrls.push(abs);
            }
          } catch {
            /* ignore */
          }
        }
        for (const m of page.matchAll(/href\s*=\s*["']([^"'#\s>]+)["']/gi)) {
          const href = m[1]!.replace(/&amp;/g, "&");
          if (STATIC_ASSET_EXT.test(href)) continue;
          if (!CONTACT_HINT.test(href)) continue;
          try {
            const abs = new URL(href, pageUrl).toString();
            if (hostOf(abs) === domain && !internal.has(abs) && !secondaryUrls.includes(abs)) {
              secondaryUrls.push(abs);
            }
          } catch {
            /* ignore */
          }
        }
      }

      // Fetch newly discovered secondary links up to page limit
      if (secondaryUrls.length > 0 && pagesScraped < 35) {
        const toFetch = secondaryUrls.slice(0, 35 - pagesScraped);
        const secPages = await Promise.all(toFetch.map((u) => safeFetch(u, 7000)));
        secPages.forEach((secPage, i) => {
          if (secPage && toFetch[i]) {
            sourceUrls.push(toFetch[i]!);
            pagesScraped++;
            texts.push(stripHtml(secPage).slice(0, 10_000));
            texts.push((secPage.match(/mailto:[^"'>\s]+/gi) ?? []).join(" "));
          }
        });
      }

      trail.push(`crawled ${pagesScraped} pages`);
    }
  }

  if (tool?.texts && tool.texts.length > 0) {
    texts.push(...tool.texts);
  }
  const joined = texts.join("\n");
  // Placeholder names ("Direction - Company", "Administration"…) are not people:
  // they are dropped here so they never drive scoring. The optional institutional
  // label is applied after scoring, and only when the user turns it on.
  const people = [...(tool?.people ?? []), ...registryPeople, ...collectPeople(joined)]
    .filter((p) => !isInstitutionalName(p.name))
    .filter((p, i, arr) => arr.findIndex((q) => q.name.toLowerCase() === p.name.toLowerCase()) === i);

  // Older OSINT workers append name-permutation guesses (first.last@domain) to
  // their email list and log "Permutator: Generated unique email for <name>".
  // Those guesses are removed unless the address really appears on a page.
  const workerGenerated = new Set<string>();
  const permutationDomain = tool?.domain ?? domain;
  if (tool && permutationDomain) {
    const joinedLower = joined.toLowerCase();
    for (const line of [...(tool.fullLog ?? []), ...tool.trail]) {
      const m = /Permutator: Generated unique email for (.+)$/i.exec(line);
      if (!m) continue;
      for (const guess of workerPermutations(m[1]!.trim(), permutationDomain)) {
        if (!joinedLower.includes(guess)) workerGenerated.add(guess);
      }
    }
    if (workerGenerated.size) trail.push(`discarded worker-generated email guesses (never saved)`);
    for (const p of people as { email?: string | null }[]) {
      if (p.email && workerGenerated.has(p.email.toLowerCase())) p.email = null;
    }
  }
  const emails = Array.from(
    new Set([
      ...(tool?.emails ?? []).filter((e) => !workerGenerated.has(e.toLowerCase())),
      ...((tool?.people ?? [])
        .map((p) => p.email)
        .filter((e): e is string => Boolean(e) && !workerGenerated.has(String(e).toLowerCase()))),
      ...collectEmails(joined, domain, company.clean_name || company.company_name),
    ]),
  );
  const phones = Array.from(
    new Set([
      ...(tool?.phones ?? []),
      ...((tool?.people ?? []).map((p) => p.phone).filter(Boolean) as string[]),
      ...collectPhones(joined),
    ]),
  );
  const finalAddress =
    address ?? tool?.address ?? extractAddress(joined, company.postal_code ?? null) ?? null;

  // The system never fabricates addresses: no assumed info@ / contact@ mailbox
  // and no first.last@domain permutations. Published generic mailboxes are
  // already part of `emails` above.
  const genericCandidates: string[] = [];
  const patternCandidates: string[] = [];


  return {
    domain,
    genericCandidates,
    emails,
    phones,
    people,
    snippets: texts.filter(Boolean).map((t) => t.slice(0, 800)).slice(0, 10),
    pagesScraped,
    socials,
    patternCandidates,
    trail,
    address: finalAddress,
    registryUrl,
    registryName,
    companyStatus,
    statusSources,
    statusConfirmations,
    statusVotes,
    sourceUrls: Array.from(
      new Set([
        ...sourceUrls,
        ...(socials.linkedin ? [socials.linkedin] : []),
        ...(socials.facebook ? [socials.facebook] : []),
        ...(socials.instagram ? [socials.instagram] : []),
        ...(socials.google_maps ? [socials.google_maps] : []),
      ]),
    ).slice(0, 30),
    rawExecutionSources: tool?.rawExecutionSources?.slice(0, 20) ?? [],
    hurdles: Array.from(new Set([...(tool?.fullLog ?? []), ...trail].filter((l) => HURDLE_LINE.test(l)))).slice(0, 40),
  };
}


// ---------------------------------------------------------------------------
// Reverse verification — no AI.
// Takes an identifier that OSINT already found (email or phone) and searches
// the open web for that literal string. We then read the pages that come back
// and check WHICH business they attach the identifier to. If those pages point
// back at the same company / domain, the identifier is corroborated. If they
// consistently point at some other business, it is flagged as conflicting.
// ---------------------------------------------------------------------------

export type ReverseCheck = {
  value: string;
  kind: "email" | "phone";
  /** Number of independent pages that contain the identifier AND the company. */
  confirmations: number;
  /** Pages that contain the identifier but never mention the company. */
  unrelated: number;
  /** True when at least one independent page ties it to this company. */
  matched: boolean;
  /** True when the identifier is published widely but never with this company. */
  conflicting: boolean;
  sources: string[];
  notes: string[];
};

function companyTokens(name: string): string[] {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(inc|incorporee|ltee|limitee|corp|corporation|enr|senc|snc|cie|company|co)\b/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4);
}

function mentionsCompany(text: string, tokens: string[], neq: string | null, domain: string | null): boolean {
  const t = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (neq && t.includes(neq.toLowerCase())) return true;
  if (domain && t.includes(domain.toLowerCase())) return true;
  if (!tokens.length) return false;
  const hits = tokens.filter((tok) => t.includes(tok)).length;
  return hits >= Math.min(2, tokens.length);
}

/** Search the literal identifier and see which business the web attaches it to. */
export async function reverseLookup(
  value: string,
  kind: "email" | "phone",
  company: { name: string; neq: string | null; domain: string | null },
  signal?: AbortSignal,
): Promise<ReverseCheck> {
  const out: ReverseCheck = {
    value,
    kind,
    confirmations: 0,
    unrelated: 0,
    matched: false,
    conflicting: false,
    sources: [],
    notes: [],
  };
  const tokens = companyTokens(company.name);
  const digits = value.replace(/\D/g, "");
  const queries =
    kind === "email"
      ? [`"${value}"`]
      : [`"${value}"`, digits.length >= 10 ? `"${digits.slice(-10, -7)}-${digits.slice(-7, -4)}-${digits.slice(-4)}"` : ""];

  const results = await Promise.all(queries.filter(Boolean).map((q) => webSearch(q)));
  const links = Array.from(new Set(results.flatMap((r) => r.links)))
    .filter((l) => isUsableHost(hostOf(l)))
    .slice(0, 6);
  const snippets = results.flatMap((r) => r.snippets);

  // Snippets alone can already tie the identifier to the company.
  for (const s of snippets) {
    if (s.toLowerCase().includes(value.toLowerCase()) || (digits.length >= 10 && s.replace(/\D/g, "").includes(digits.slice(-10)))) {
      if (mentionsCompany(s, tokens, company.neq, company.domain)) {
        out.confirmations += 1;
        out.notes.push("search snippet ties it to the company");
        break;
      }
    }
  }

  const pages = await Promise.all(links.map((l) => safeFetch(l, 8000, signal).then((h) => ({ url: l, html: h }))));
  for (const p of pages) {
    if (!p.html) continue;
    const text = stripHtml(p.html);
    const hasValue =
      text.toLowerCase().includes(value.toLowerCase()) ||
      (kind === "phone" && digits.length >= 10 && text.replace(/\D/g, "").includes(digits.slice(-10)));
    if (!hasValue) continue;
    const host = hostOf(p.url) ?? p.url;
    if (mentionsCompany(text, tokens, company.neq, company.domain) || (company.domain && host === company.domain)) {
      out.confirmations += 1;
      out.sources.push(host);
      out.notes.push(`${host} publishes it together with the company`);
    } else {
      out.unrelated += 1;
      out.notes.push(`${host} publishes it but never names the company`);
    }
  }

  out.matched = out.confirmations > 0;
  out.conflicting = out.confirmations === 0 && out.unrelated >= 2;
  if (!out.matched && !out.conflicting) out.notes.push("no independent page links this identifier to the company");
  return out;
}

/**
 * Follow-up scrape of a website the AI proposed: reads the home + contact pages
 * and returns only emails on that domain, phones and an address found there.
 */
export async function scrapeProposedSite(
  domain: string,
  postalHint: string | null,
  signal?: AbortSignal,
  anchor?: { phone?: string | null; postal?: string | null; city?: string | null; name?: string | null },
): Promise<{ pages: number; emails: string[]; phones: string[]; address: string | null }> {
  const d = domain.toLowerCase().replace(/^www\./, "");
  const urls = [`https://${d}`, `https://${d}/contact`, `https://${d}/nous-joindre`, `https://${d}/contactez-nous`];
  const pages = await Promise.all(urls.map((u) => safeFetch(u, 8000, signal).catch(() => null)));
  const text = pages.filter(Boolean).map((p) => stripHtml(p!).slice(0, 15000)).join("\n");
  if (!text) return { pages: 0, emails: [], phones: [], address: null };
  // the AI can name the wrong business: its site has to show this company's phone, postal code or city
  if (anchor && !pageShowsCompany(pages.filter(Boolean).join("\n"), anchor)) {
    return { pages: 0, emails: [], phones: [], address: null };
  }
  return {
    pages: pages.filter(Boolean).length,
    emails: collectEmails(text, d).filter((e) => e.endsWith(`@${d}`) || e.endsWith(`.${d}`)).slice(0, 5),
    phones: collectPhones(text).slice(0, 3),
    address: extractAddress(text, postalHint),
  };
}
