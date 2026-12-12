// ============================================================================
// RECYC OSINT - ENRICHMENT & QUEUE ORCHESTRATION PIPELINE (SERVER-SIDE)
// ============================================================================
// Multi-Stage Processing Pipeline:
// 1. Queue Lease & Claim: Atomically claims queued company records using
//    PostgreSQL RPC `claim_job_rows` with SKIP LOCKED to prevent duplicate work.
// 2. Stage 1 (OSINT & Heuristics): Mines corporate registries (REQ by NEQ),
//    searches Google/DuckDuckGo, crawls company domains, and parses executive cards.
// 3. Stage 1b (Reverse Verification): Cross-references extracted emails and phones
//    against third-party Canadian business directories to confirm authenticity.
// 4. Stage 2 (AI Fallback): Escalates to Gemini, OpenAI, Claude, or custom LLMs
//    only if OSINT confidence is below user-configured threshold, grounding the
//    model strictly on scraped evidence.
// 5. Contact Scoring & Storage: Ranks executive addresses above generic company
//    inboxes, computes confidence (0-5), and records provenance metadata.
// ============================================================================
import { buildReferences, collectiveScore, getEvidenceRubric, scoreLabel } from "./domain-authority";
import { addressFromSourceRow, activityFromSourceRow, tradeNamesFromSourceRow, cleanCompanyName, cityFromSourceRow } from "./req";
import { knownContactFromSourceRow, sourceValue, type ColumnMap } from "./columns";
import { isRoleMailbox } from "./export-format";
import { cleanPersonName, isValidPersonName, isInstitutionalName, type Evidence } from "./osint.server";
import {
  guardRow,
  sharedDomainAllowed,
  isBlockedSite,
  isFreeMailDomain,
  isEducationalDomain,
  isEducationalInstitution,
  emailMatchesCompany,
  domainResemblesName,
  cleanDomain,
  sameBrandDomain,
  isNumberedCompanyName,
  isChainSiteForOther,
} from "./domain-guard";
import { MAX_IN_APP_PARALLEL_ROWS, RUNNER_ONLINE_WINDOW_MS, runnerServesUser } from "./parallel";
import { buildSystemPrompt } from "./ai-prompt";
import { localMatchesPerson } from "./person-match";
import { cleanDbText, cleanForDb, compactLogLine, isLargeBatch } from "./db-text";
import { isPlaceholderEmail } from "./email-junk";

const DEFAULT_BATCH_SIZE = 2; // system default: one bounded concurrent wave per invocation
export const MIN_BATCH_SIZE = 1;
export const MAX_BATCH_SIZE = MAX_IN_APP_PARALLEL_ROWS; // 25
export const MAX_ROW_ATTEMPTS = 5;

type AnySupabase = {
  from: (t: string) => any;
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: any; error: any }>;
};

export type AdditionalExecutive = {
  name: string;
  title: string;
  email: string | null;
  phone: string | null;
  confidence: number;
  status: "Verified" | "MX Verified" | "Unverified" | "Invalid";
};

export type EnrichResult = {
  executive_name: string | null;
  title: string | null;
  email: string | null;
  phone: string | null;
  domain: string | null;
  verification_status: "Verified" | "MX Verified" | "Unverified" | "Invalid";
  confidence: number;
  source: string;
  address: string | null;
  linkedin_url: string | null;
  facebook_url: string | null;
  registry_url: string | null;
  company_status: string | null;
  email_type: "executive" | "company" | "personal" | "unknown";
  verification_details: Record<string, unknown>;
  additional_executives?: AdditionalExecutive[];
};


/** DNS-over-HTTPS MX lookup with Cloudflare + Google DNS dual-provider resilience and retry. */
export async function hasMx(domain: string, signal?: AbortSignal): Promise<boolean> {
  const clean = domain.trim().toLowerCase().replace(/^www\./, "");
  if (!clean || !clean.includes(".")) return false;

  for (let attempt = 0; attempt < 2; attempt++) {
    // 1. Primary: Cloudflare DoH
    try {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(clean)}&type=MX`,
        { headers: { accept: "application/dns-json" }, signal: signal ?? null },
      );
      if (res.ok) {
        const json = (await res.json()) as { Answer?: { type: number; data: string }[] };
        if (json.Answer && json.Answer.some((a) => a.type === 15)) {
          return true;
        }
      }
    } catch {}

    // 2. Fallback: Google DNS DoH
    try {
      const gRes = await fetch(
        `https://dns.google/resolve?name=${encodeURIComponent(clean)}&type=MX`,
        { headers: { accept: "application/json" }, signal: signal ?? null },
      );
      if (gRes.ok) {
        const json = (await gRes.json()) as { Answer?: { type: number; data: string }[] };
        if (json.Answer && json.Answer.some((a) => a.type === 15)) {
          return true;
        }
      }
    } catch {}

    if (attempt === 0 && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  return false;
}

type ProviderConfig = { url: string; headers: Record<string, string>; model: string };

function resolveProvider(model: string, keys: Record<string, string | null>): ProviderConfig {
  // One of the saved OpenAI-compatible services: svc:<service id>:<model>
  const saved = /^svc:([^:]+):(.+)$/.exec(model);
  if (saved) {
    const base = (keys[`svc:${saved[1]}:url`] ?? "").replace(/\/+$/, "");
    const key = keys[`svc:${saved[1]}:key`];
    if (!base || !key) throw new Error("That AI service is no longer configured — check API Settings.");
    return {
      url: `${base}/chat/completions`,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      model: saved[2]!,
    };
  }
  // Any OpenAI-compatible service the user configured (e.g. Mammouth AI).
  if (model.startsWith("custom/")) {
    const key = keys["custom_ai_key"];
    if (!key) throw new Error("Custom AI service key missing — add it in API Settings.");
    const base = (keys["custom_ai_base_url"] || "https://api.mammouth.ai/v1").replace(/\/+$/, "");
    return {
      url: `${base}/chat/completions`,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      model: model.replace("custom/", ""),
    };
  }
  if (model.startsWith("perplexity/")) {

    const key = keys["perplexity_key"];
    if (!key) throw new Error("Perplexity API key missing — add it in API Settings.");
    return {
      url: "https://api.perplexity.ai/chat/completions",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      model: model.replace("perplexity/", ""),
    };
  }
  if (model.startsWith("anthropic/") && keys["anthropic_key"]) {
    return {
      url: "https://api.anthropic.com/v1/messages",
      headers: {
        "x-api-key": keys["anthropic_key"]!,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      model: "claude-sonnet-4-20250514",
    };
  }
  if (model.startsWith("openai/") && keys["openai_key"]) {
    return {
      url: "https://api.openai.com/v1/chat/completions",
      headers: { authorization: `Bearer ${keys["openai_key"]}`, "content-type": "application/json" },
      model: model.replace("openai/", ""),
    };
  }
  // Explicit "gemini/" prefix = always the user's own Google AI Studio key.
  if (model.startsWith("gemini/")) {
    const key = keys["gemini_key"];
    if (!key) throw new Error("Google Gemini API key missing — add it in API Settings.");
    return {
      url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      model: model.replace("gemini/", ""),
    };
  }
  if (model.startsWith("google/") && keys["gemini_key"]) {
    return {
      url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      headers: { authorization: `Bearer ${keys["gemini_key"]}`, "content-type": "application/json" },
      model: model.replace("google/", ""),
    };
  }
  const fallbackKey = process.env["AI_GATEWAY_KEY"] || process.env["GEMINI_API_KEY"] || process.env["OPENAI_API_KEY"];
  if (!fallbackKey) throw new Error("No AI key configured. Please configure your Gemini, OpenAI, or custom LLM key in Settings.");
  return {
    url: process.env["AI_GATEWAY_URL"] || "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    headers: { authorization: `Bearer ${fallbackKey}`, "content-type": "application/json" },
    model,
  };
}

export class BlockedError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/**
 * A row failure that retrying cannot fix (the AI key is rejected, no AI credits
 * left and the batch said not to keep OSINT-only results). The row is marked
 * failed at once instead of re-running the whole search 5 times.
 */
export class PermanentRowError extends Error {}

/**
 * AI providers that refused a key recently, so the next rows do not spend the
 * live web sweep (paid search credits) and a round trip on a call that cannot
 * work. In memory only, per process; cleared after 15 minutes.
 */
const aiDown = new Map<string, { until: number; reason: string }>();
const AI_DOWN_MS = 15 * 60_000;

function aiKeyId(model: string, keys: Record<string, string | null>): string {
  const k = Object.values(keys).filter(Boolean).join("|");
  return `${model.split("/")[0]}:${k.length}:${k.slice(-4)}`;
}

/** Why the AI call failed, in plain words, and whether trying again could help. */
export function classifyAiError(err: unknown): { kind: "key" | "credits" | "rate" | "other"; reason: string } {
  const msg = err instanceof Error ? err.message : String(err);
  const status = err instanceof BlockedError ? err.status : Number((/AI error (\d{3})/.exec(msg) ?? [])[1] ?? 0);
  if (/api key|api_key|invalid_argument|unauthori[sz]ed|permission|no ai key|key missing|invalid x-api-key/i.test(msg) || status === 401)
    return { kind: "key", reason: "the AI key was rejected (check it in API Settings)" };
  if (status === 402 || /quota|credit|billing|spend|insufficient|exceeded your current/i.test(msg))
    return { kind: "credits", reason: "no AI credits left / spending limit reached" };
  if (status === 403) return { kind: "key", reason: "the AI provider refused this key (403)" };
  if (status === 429) return { kind: "rate", reason: "the AI provider is rate limiting (429)" };
  return { kind: "other", reason: `the AI call failed (${msg.slice(0, 120)})` };
}

const SYSTEM_PROMPT = buildSystemPrompt(null);


/** Cache of "requested Gemini model -> model that actually exists on this key". */
const geminiModelFix = new Map<string, string>();

/** Ask Google AI Studio which models this key can use, and pick the closest match. */
async function resolveGeminiModel(
  key: string,
  requested: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
      { signal: signal ?? null },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { models?: { name?: string; supportedGenerationMethods?: string[] }[] };
    const names = (json.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? ["generateContent"]).includes("generateContent"))
      .map((m) => (m.name ?? "").replace(/^models\//, ""))
      .filter((n) => n.startsWith("gemini") && !/embedding|vision|aqa|image|tts|live/i.test(n));
    if (!names.length) return null;
    const wantsPro = /pro/i.test(requested);
    const rank = (n: string) => {
      let score = 0;
      if (wantsPro === /pro/i.test(n)) score += 40;
      if (/latest/.test(n)) score += 12;
      if (/flash/i.test(n) && !wantsPro) score += 8;
      if (/preview|exp/i.test(n)) score -= 15;
      const version = Number.parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) ?? [])[1] ?? "0");
      return score + version * 3;
    };
    return names.sort((a, b) => rank(b) - rank(a))[0] ?? null;
  } catch {
    return null;
  }
}

async function callModel(
  model: string,
  keys: Record<string, string | null>,
  prompt: string,
  signal?: AbortSignal,
  systemPrompt: string = SYSTEM_PROMPT,
): Promise<Record<string, unknown>> {
  const cfg = resolveProvider(model, keys);
  const isAnthropic = cfg.url.includes("anthropic.com");
  const isGoogleDirect = cfg.url.includes("generativelanguage.googleapis.com");

  const buildBody = (modelId: string) =>
    isAnthropic
      ? {
          model: modelId,
          max_tokens: 400,
          system: systemPrompt,
          messages: [{ role: "user", content: prompt }],
        }
      : {
          model: modelId,
          ...(modelId.startsWith("gpt-5.6") ? { reasoning_effort: "none" } : {}),
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: prompt },
          ],
        };

  let modelId = (isGoogleDirect && geminiModelFix.get(cfg.model)) || cfg.model;

  const post = (id: string) =>
    fetch(cfg.url, {
      method: "POST",
      headers: cfg.headers,
      body: JSON.stringify(buildBody(id)),
      signal: signal ?? null,
    });

  let res = await post(modelId);

  // Google retires model aliases regularly: discover a live one and retry once.
  if (!res.ok && res.status === 404 && isGoogleDirect && keys["gemini_key"]) {
    const replacement = await resolveGeminiModel(keys["gemini_key"]!, modelId, signal);
    if (replacement && replacement !== modelId) {
      geminiModelFix.set(cfg.model, replacement);
      modelId = replacement;
      res = await post(modelId);
    }
  }

  if (!res.ok) {
    const text = await res.text();
    if ([402, 403].includes(res.status)) throw new BlockedError(text.slice(0, 300), res.status);
    if (res.status === 429) throw new BlockedError("Rate limited by the AI provider.", 429);
    if (res.status === 404 && isGoogleDirect) {
      throw new Error(
        `AI error 404: model "${modelId}" is not available on your Gemini key. Pick "Gemini Flash (latest)" in API Settings.`,
      );
    }
    throw new Error(`AI error ${res.status}: ${text.slice(0, 200)}`);
  }

  const json = (await res.json()) as any;
  const content: string = isAnthropic
    ? (json.content?.[0]?.text ?? "")
    : (json.choices?.[0]?.message?.content ?? "");
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) return {};
  try {
    return JSON.parse(match[0]);
  } catch {
    return {};
  }
}

const DISPOSABLE = /(mailinator|guerrillamail|10minutemail|yopmail|tempmail|trashmail)\./;

const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.ca", "hotmail.com", "hotmail.ca",
  "outlook.com", "live.com", "live.ca", "msn.com", "icloud.com", "me.com", "aol.com",
  "protonmail.com", "proton.me", "gmx.com", "mail.com", "videotron.ca", "sympatico.ca",
  "bell.net", "globetrotter.net", "hotmail.fr", "yahoo.fr",
]);

const ROLE_LOCAL = /^(info|contact|admin|sales|support|service|ventes|bureau|reception|accueil|hello|office|comptabilite|accounting)$/i;

/**
 * Mailboxes that are real and published but the wrong door for a sales
 * message: hiring, press, investors, legal, one shop abroad (recruit@,
 * candidatures@, marine.media@, investor.relations@, flagshiprome@).
 */
const NOT_FOR_OUTREACH_WORD =
  /^(recruit\w*|recrut\w*|careers?|carrieres?|candidatures?|cv|emplois?|jobs?|hiring|rh|hr|humanresources|ressourceshumaines|media|medias|presse|press|pr|investors?|investisseurs?|ir|privacy\w*|confidentialit\w*|confidential\w*|vieprivee|dpo|legal|juridique|compliance|ethics|ethique|whistleblow\w*|noreply|donotreply|unsubscribe|newsletter|webmaster|flagship\w*)$/i;

export function isNotForOutreach(email: string | null | undefined): boolean {
  const local = (email?.split("@")[0] ?? "").toLowerCase();
  if (!local) return false;
  if (/^(no-?reply|do-?not-?reply)$/.test(local) || /^flagship/.test(local)) return true;
  return local.split(/[._+-]/).some((t) => NOT_FOR_OUTREACH_WORD.test(t));
}

/** Generic DNS-over-HTTPS lookup with dual-provider resilience (Cloudflare + Google DNS) and retry. */
async function dns(name: string, type: "MX" | "A" | "TXT", signal?: AbortSignal): Promise<string[]> {
  const clean = name.trim().toLowerCase().replace(/^www\./, "");
  if (!clean || !clean.includes(".")) return [];

  for (let attempt = 0; attempt < 2; attempt++) {
    // 1. Primary: Cloudflare DoH
    try {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(clean)}&type=${type}`,
        { headers: { accept: "application/dns-json" }, signal: signal ?? null },
      );
      if (res.ok) {
        const json = (await res.json()) as { Answer?: { data: string }[] };
        const answers = (json.Answer ?? []).map((a) => a.data).filter(Boolean);
        if (answers.length > 0) return answers;
      }
    } catch {}

    // 2. Fallback: Google DNS DoH
    try {
      const gRes = await fetch(
        `https://dns.google/resolve?name=${encodeURIComponent(clean)}&type=${type}`,
        { headers: { accept: "application/json" }, signal: signal ?? null },
      );
      if (gRes.ok) {
        const json = (await gRes.json()) as { Answer?: { data: string }[] };
        const answers = (json.Answer ?? []).map((a) => a.data).filter(Boolean);
        if (answers.length > 0) return answers;
      }
    } catch {}

    if (attempt === 0 && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  return [];
}

/**
 * Big platform / vendor domains. An address on one of these is a support or
 * notification mailbox scraped from a cookie banner, hosting page, or marketplace
 * (e.g. LightInTheBox, AliExpress, Temu, Amazon) — never the contact of a local business.
 * Note: Consumer ISPs and webmail providers (Videotron, Bell, Telus, Gmail, etc.)
 * are deliberately NOT treated as vendors here, as Quebec SMBs routinely rely on them.
 */
const VENDOR_DOMAINS =
  /^(?:.*\.)?(amazon|amazonaws|aws|google|gstatic|youtube|microsoft|office365|outlook365|apple|meta|facebook|instagram|whatsapp|linkedin|twitter|x|tiktok|paypal|stripe|shopify|wix|wixpress|squarespace|wordpress|automattic|godaddy|cloudflare|namecheap|hostinger|bluehost|mailchimp|sendgrid|mailgun|hubspot|salesforce|zendesk|intercom|sentry|adobe|oracle|ibm|yelp|indeed|glassdoor|tripadvisor|kijiji|pagesjaunes|yellowpages|canada411|lightinthebox|miniinthebox|aliexpress|alibaba|temu|shein|wish|dhgate|ebay|etsy|walmart|bestbuy|costco|homedepot|rona|canadiantire|wayfair|overstock|例)\.[a-z.]{2,}$/i;

export function isVendorDomain(domain: string | null | undefined): boolean {
  if (!domain) return false;
  const d = domain.toLowerCase().trim();
  if (isFreeMailDomain(d) || isEducationalDomain(d)) return false;
  return isBlockedSite(d) || VENDOR_DOMAINS.test(d);
}

export type EmailAssessment = {
  status: "Verified" | "MX Verified" | "Unverified" | "Invalid";
  confidence: number;
  email_type: "executive" | "company" | "personal" | "unknown";
  signals: Record<string, boolean | number | string>;
  reasons: string[];
};

export type AssessContext = {
  /** How this address was obtained. */
  origin: "own-domain" | "web" | "pattern" | "generic" | "ai";
  /** The company's confirmed web domain, when known. */
  companyDomain?: string | null;
  /** Company name for verifying branded mailboxes (e.g. gourmandelice30@gmail.com). */
  companyName?: string | null;
  /** Executive name the address is supposed to belong to. */
  personName?: string | null;
  /** Raw page text collected during OSINT, used to count corroborating sources. */
  corpus?: string[];
  /** Other people seen on the company's pages or in the registry (not names read from an address). */
  otherPeople?: string[];
};

function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 3);
}


/**
 * Multi-signal verification. An address is only "Verified" when the mail
 * domain really accepts mail AND the address is corroborated by independent
 * public evidence (own-domain page, name match, or several sources).
 */
export async function assessEmail(email: string, ctx: AssessContext, signal?: AbortSignal): Promise<EmailAssessment> {
  const reasons: string[] = [];
  const signals: Record<string, boolean | number | string> = { origin: ctx.origin };

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { status: "Invalid", confidence: 0, email_type: "unknown", signals, reasons: ["Malformed address"] };
  }
  const [local, domain] = [email.split("@")[0]!.toLowerCase(), email.split("@")[1]!.toLowerCase()];

  // A big-platform mailbox (amazon.com, google.com, wixpress…) is never this
  // company's contact, no matter how healthy its DNS looks.
  if (isVendorDomain(domain) && domain !== (ctx.companyDomain ?? "").toLowerCase()) {
    return {
      status: "Invalid",
      confidence: 0,
      email_type: "unknown",
      signals: { ...signals, vendor_domain: true },
      reasons: [`${domain} is a third-party platform mailbox, not this company's address`],
    };
  }

  if (DISPOSABLE.test(domain)) {
    return { status: "Invalid", confidence: 0, email_type: "unknown", signals, reasons: ["Disposable mail domain"] };
  }

  const [mxRecords, aRecords, txt, dmarc] = await Promise.all([
    dns(domain, "MX", signal),
    dns(domain, "A", signal),
    dns(domain, "TXT", signal),
    dns(`_dmarc.${domain}`, "TXT", signal),
  ]);
  const mx = mxRecords.length > 0;
  const spf = txt.some((t) => t.toLowerCase().includes("v=spf1"));
  const hasDmarc = dmarc.some((t) => t.toLowerCase().includes("v=dmarc1"));
  signals["mx"] = mx;
  signals["a_record"] = aRecords.length > 0;
  signals["spf"] = spf;
  signals["dmarc"] = hasDmarc;
  signals["mx_host"] = mxRecords[0]?.split(" ").pop() ?? "";

  if (!mx) {
    reasons.push("Domain has no mail server (MX) — mail cannot be delivered");
    return { status: "Invalid", confidence: 0, email_type: "unknown", signals, reasons };
  }
  reasons.push(`Mail server found: ${String(signals["mx_host"] ?? domain)}`);
  if (spf) reasons.push("Domain publishes an SPF sender policy");
  if (hasDmarc) reasons.push("Domain publishes a DMARC policy");

  const freemail = isFreeMailDomain(domain) || FREEMAIL.has(domain);
  const isEdu = isEducationalDomain(domain) || Boolean(ctx.companyName && isEducationalInstitution(ctx.companyName));
  const role = ROLE_LOCAL.test(local.replace(/[._-].*$/, "")) || ROLE_LOCAL.test(local);
  signals["freemail"] = freemail;
  signals["educational"] = isEdu;
  signals["role_account"] = role;

  const exactCompanyDomain = Boolean(
    ctx.companyDomain &&
      (domain === ctx.companyDomain.toLowerCase() || domain.endsWith(`.${ctx.companyDomain.toLowerCase()}`)),
  );
  // acme.de for a company whose site is acme.ca: the same name on another country's
  // ending is the company's main domain, used from anywhere.
  const siblingDomain = !exactCompanyDomain && sameBrandDomain(domain, ctx.companyDomain);
  const onCompanyDomain = exactCompanyDomain || siblingDomain;
  signals["on_company_domain"] = onCompanyDomain;
  if (exactCompanyDomain) reasons.push("Address is on the company's own web domain");
  if (siblingDomain)
    reasons.push(`Address is on ${domain}, the same company name as its site ${ctx.companyDomain} (another country's ending)`);
  if (isEdu) reasons.push("Institutional / educational domain (.edu, university, college, school)");

  // Company match: does the local part directly identify the company name?
  // Vital for Quebec & Canadian SMBs that use Gmail/Hotmail/Videotron (e.g. gourmandelice30@gmail.com).
  // An address on some other business's domain (web agency footer, supplier) only
  // counts as the company's when that domain itself carries the company name.
  const offDomain = Boolean(ctx.companyDomain && !onCompanyDomain && !freemail && !isEdu);
  signals["off_domain"] = offDomain;
  const companyMatch = Boolean(
    ctx.companyName &&
      emailMatchesCompany(email, ctx.companyName) &&
      (!offDomain || domainResemblesName(domain, ctx.companyName)),
  );
  signals["company_match"] = companyMatch;
  if (companyMatch) {
    reasons.push(`Mailbox explicitly matches company name (${ctx.companyName})`);
  } else if (freemail) {
    reasons.push("Free consumer mailbox — ownership cannot be proven by domain");
  }

  // Corroboration: how many distinct scraped documents literally contain it.
  const corpus = ctx.corpus ?? [];
  const mentions = corpus.filter((doc) => doc.toLowerCase().includes(email)).length;
  signals["source_mentions"] = mentions;
  if (mentions > 0) reasons.push(`Published on ${mentions} scraped page${mentions > 1 ? "s" : ""}`);

  // Name match: does the local part actually match the executive's name?
  let nameMatch = false;
  if (ctx.personName) {
    nameMatch = localMatchesPerson(local, ctx.personName);
  }
  signals["name_match"] = nameMatch;
  if (nameMatch) reasons.push(`Local part matches executive (${ctx.personName})`);
  const otherPersonMatch = !nameMatch && (ctx.otherPeople ?? []).some((n) => localMatchesPerson(local, n));
  if (otherPersonMatch) reasons.push("Local part matches a person named on the company's pages or in the registry");
  // james.sanders@telus.net on a page about Literie Primo: a free mailbox that names
  // neither the company nor anyone known at it is someone else's until proven otherwise.
  const strangerFreeMail = freemail && !isEdu && !companyMatch && !nameMatch && !otherPersonMatch;
  signals["stranger_free_mail"] = strangerFreeMail;

  const email_type: EmailAssessment["email_type"] = nameMatch || ctx.origin === "pattern"
    ? "executive"
    : companyMatch || role || onCompanyDomain || isEdu
      ? "company"
      : freemail
        ? "personal"
        : "unknown";

  // Scoring — strictly grounded in the User's Evidence Criteria Rubric (0 to 5):
  // 5: Executive name, title, telephone number, and email address are corroborated across at least two independent public sources.
  // 4: A named decision-maker is identified, and the associated email address is published on the company’s website or an official registry.
  // 3: Executive name and corporate domain are identified, and a candidate email passes the passive MX check but lacks public confirmation.
  // 2: Only a generic role-based email address is identified, without a verified link to an executive.
  // 1: Domain resolves, but no corroborated email address, telephone number, or executive record is identified.
  // 0: Domain unresolved, DNS check fails, or no usable web presence is identified.
  const hasExecutive = Boolean(
    nameMatch || (ctx.personName && ctx.personName.trim().length >= 3) || ctx.origin === "pattern",
  );

  let confidence: number;
  let status: EmailAssessment["status"];

  if (offDomain && !companyMatch) {
    // Published, but on another business's domain: never Verified.
    confidence = nameMatch ? 3 : 2;
    status = nameMatch ? "MX Verified" : "Unverified";
    reasons.push(
      `Address is on ${domain}, not on the company's site (${ctx.companyDomain}) — not proven to be the company's mailbox`,
    );
  } else if (strangerFreeMail) {
    confidence = 2;
    status = mentions >= 1 ? "MX Verified" : "Unverified";
    reasons.push(
      `Free mailbox (${domain}) that names neither the company nor ${ctx.personName ?? "a person known at the company"} — not proven to be the company's`,
    );
  } else if (hasExecutive) {
    if (mentions >= 2 && nameMatch) {
      confidence = 5;
      status = "Verified";
      reasons.push(
        "Executive name, title/role, and email corroborated across at least 2 independent public sources (Eligible for outreach review)",
      );
    } else if (mentions >= 1 || onCompanyDomain || companyMatch) {
      confidence = 4;
      status = "Verified";
      reasons.push(
        "Named decision-maker identified with published email on company website or registry (Eligible for outreach review)",
      );
    } else {
      confidence = 3;
      status = "MX Verified";
      reasons.push(
        "Executive name and corporate domain identified with valid MX, but lacks public confirmation (Internal hypothesis)",
      );
    }
  } else {
    confidence = 2;
    status = mentions >= 1 ? "MX Verified" : "Unverified";
    reasons.push(
      "Only a generic role-based email address is identified, without a verified link to an executive (Secondary institutional contact)",
    );
  }

  const rubric = getEvidenceRubric(confidence);
  signals["evidence_criteria"] = rubric.criteria;
  signals["evidence_action"] = rubric.action;

  return { status, confidence, email_type, signals, reasons };
}

/** Backwards-compatible thin check used for quick MX gating. */
export async function verifyEmail(email: string): Promise<{ ok: boolean; mx: boolean }> {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { ok: false, mx: false };
  const domain = email.split("@")[1]!;
  if (DISPOSABLE.test(domain)) return { ok: false, mx: false };
  const mx = await hasMx(domain);
  return { ok: mx, mx };
}


export type EnrichTargets = {
  email?: boolean;
  phone?: boolean;
  domain?: boolean;
  linkedin?: boolean;
  facebook?: boolean;
  domainGuess?: boolean;
  deepCrawl?: boolean;
  /** Serper.dev search, only used when the worker's .env has SERPER_API_KEY. */
  serper?: boolean;
  /**
   * Deprecated and ignored: email addresses are never generated from names.
   * Kept so the targets of older batches still type-check.
   */
  patternEmails?: boolean;
  /**
   * When no named person is found, label the record "Direction - <Company>"
   * (title "Direction / Contact Institutionnel"). Off unless the user ticks it.
   * It only sets the contact label — it never creates an email address.
   */
  institutionalFallback?: boolean;
  /**
   * Most contacts saved per company: 1 = only the main contact, more = also the other
   * people found there, one row each. Missing (older batches) = 10, as before.
   */
  contactsPerCompany?: number;
  /** Which uploaded column holds what (company, contact name, phone...). Missing = detect from the headers. */
  columnMap?: Record<string, string>;
  registry?: boolean;
  directories?: boolean;
  address?: boolean;
  useAiFallback?: boolean;
  /** Skip the OSINT crawl entirely and rely on the AI agent only. */
  skipOsint?: boolean;
  /** AI instructions active in Settings when the batch was created (missing = built-in prompt). */
  aiPrompt?: string | null;
  aiPromptName?: string | null;
  /** Set while a row runs (not stored): when its deadline ends, in ms since epoch. */
  deadlineAt?: number;
  /**
   * Minimum OSINT confidence (0-5) that is good enough to skip the AI agent.
   * 0 = only call AI when OSINT found nothing usable (default).
   * 5 = always call AI unless OSINT is perfectly verified.
   */
  aiFallbackMinScore?: number;
  /**
   * What to do when the AI cannot be used (key rejected, no credits, rate limit):
   *  "auto" (default) = keep the OSINT result when it has something usable (an email,
   *                     or a phone with a website / map listing), otherwise fail the row;
   *  "save" = always keep whatever OSINT found;
   *  "skip" = never keep it: the row fails (once, without retries) with a summary.
   */
  aiUnavailable?: "auto" | "save" | "skip";

  keywords?: string;
  /** Geographic scope, e.g. "Canada" or "Québec, Canada". */
  region?: string;
  /** Ignore results hosted on foreign country domains. */
  countryLock?: boolean;
  /** Extra websites to search and crawl thoroughly (one host per line). */
  customSites?: string[];
  /** Accept a generic company mailbox when no executive email is found. */
  allowGenericEmail?: boolean;
  /** Record the registry legal status (active / dissolved). Default on. */
  companyStatus?: boolean;
  /** Skip social searches (Facebook, Instagram, LinkedIn) that keep finding nothing. Default off. */
  creditSaver?: boolean;
  /** Do not take a chain / franchise website, or one shared by many companies, as this company's site. Default off. */
  chainGuard?: boolean;
  /** Prefer the company's main mailbox over staff who are not the named executive. Default off. */
  preferMainMailbox?: boolean;
  /** Skip numbered companies (9123-4567 Québec inc.) that have no trade name. Default off. */
  skipNumbered?: boolean;
};


export type StepLogger = (message: string, level?: "info" | "success" | "warn" | "error") => Promise<void>;

/**
 * Plausible own-domain bases for a company name (no TLD), e.g.
 * "Les Plastiques Gagnon inc." -> ["plastiquesgagnon", "plastiques-gagnon", "gagnon"].
 */
export function domainGuesses(companyName: string): string[] {
  const stop = new Set([
    "le", "la", "les", "l", "de", "des", "du", "the", "and", "et",
    "inc", "inc.", "ltee", "ltée", "ltd", "limited", "llc", "co", "corp",
    "enr", "enr.", "srl", "sencrl", "senc", "cie", "group", "groupe",
  ]);
  const words = companyName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((w) => w && !stop.has(w));
  if (!words.length) return [];
  const joined = words.join("");
  const hyphen = words.join("-");
  const initials = words.length >= 2 ? words.map((w) => w[0]).join("") : "";
  const out = [joined, hyphen, words[0]!, words[words.length - 1]!, initials];
  return dedupeList(out.filter((w) => w.length >= 3), 5);
}

/** Dedupe + cap a list of short strings so prompts stay small. */
function dedupeList(items: string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const v = String(raw).trim();
    const k = v.toLowerCase();
    if (!v || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

/** Normalised fingerprint used to drop near-identical extracts. */
function shingle(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9@. ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}

const SIGNAL_RE =
  /([\w.+-]+@[\w-]+\.[a-z]{2,})|((\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})|(pr[ée]sident|directeur|directrice|propri[ée]taire|fondateur|fondatrice|g[ée]rant|owner|ceo|cfo|vice-pr[ée]sident|associ[ée])/i;

/**
 * Token-efficient sampling (v2). Instead of shipping 320-char raw chunks, we
 * split each page into sentences, keep only the *sentence windows* that carry a
 * contact or executive signal, drop near-duplicates, rank them, and hard-cap
 * the result. Typical prompt payload: ~1.2k chars instead of ~10k.
 */
function sampleSnippets(snippets: string[], companyName: string, maxChars = 1200): string {
  const tokens = companyName
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 3);

  const seen = new Set<string>();
  const scored: { s: string; score: number }[] = [];

  for (const raw of snippets.slice(0, 12)) {
    const sentences = String(raw)
      .replace(/\s+/g, " ")
      .split(/(?<=[.!?;•|])\s+|\s{2,}/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 25 && x.length <= 240);

    for (const [i, sentence] of sentences.entries()) {
      if (!SIGNAL_RE.test(sentence)) continue;
      // keep one neighbouring sentence for context (names often sit next door)
      const neighbour = sentences[i + 1];
      const window = neighbour && neighbour.length < 120 ? `${sentence} ${neighbour}` : sentence;
      const key = shingle(window);
      if (seen.has(key)) continue;
      seen.add(key);

      const low = window.toLowerCase();
      let score = 0;
      if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(window)) score += 5;
      if (/(pr[ée]sident|directeur|directrice|propri[ée]taire|fondateur|owner|ceo|associ[ée]|g[ée]rant)/i.test(low))
        score += 4; // executive lines are what we are actually after
      if (/(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/.test(window)) score += 2;
      if (/\b(info|contact|ventes|sales|service)@/i.test(window)) score -= 2; // generic mailbox noise
      score += tokens.filter((t) => low.includes(t)).length;
      if (score > 0) scored.push({ s: window, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const parts: string[] = [];
  let used = 0;
  for (const { s } of scored) {
    if (used + s.length > maxChars) continue;
    parts.push(s);
    used += s.length;
    if (parts.length >= 10) break;
  }
  return parts.join("\n---\n");
}

/** Does this mailbox local-part look like a real person (vs a department)? */
function looksPersonal(email: string, people: { name: string }[]): boolean {
  const local = (email.split("@")[0] ?? "").toLowerCase();
  if (!local || ROLE_LOCAL.test(local.replace(/[._-].*$/, ""))) return false;
  if (isNotForOutreach(email)) return false; // marine.media@ has a first.last shape but is a press desk
  const bare = local.replace(/[^a-z]/g, "");
  for (const p of people) {
    const parts = p.name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .split(/\s+/)
      .map((x) => x.replace(/[^a-z]/g, ""))
      .filter((x) => x.length >= 3);
    if (parts.some((x) => bare.includes(x))) return true;
  }
  // first.last / f.last shapes without a matching known person
  return /^[a-z]{2,}[._-][a-z]{2,}$/.test(local);
}

/**
 * Who goes next to the chosen email. A person whose name is in the address wins;
 * a first.last address with nobody matching gets that name (frederic.mireault@ is
 * not "Camille L."); otherwise the main contact as before.
 */
/**
 * The worker names some mailboxes after their letters (jdalton@ -> "J. Dalton",
 * title "Direction"). Such a name is a reading of the address, not a person seen
 * on a page or in the registry.
 */
const MAILBOX_NAME_TITLE = /^Direction(?: \/ Contact Ex[ée]cutif)?$/i;
function isMailboxReadName(p: { name: string; title?: string | null; email?: string | null } | null | undefined): boolean {
  return !!p && !!p.email && MAILBOX_NAME_TITLE.test((p.title ?? "").trim());
}

function personForEmail<P extends { name: string; title?: string | null }>(
  email: string | null,
  people: P[],
  fallback: P | null,
): P | { name: string; title: string | null } | null {
  if (!email) return fallback;
  const match = people.find((p) => emailMatchesPerson(email, p));
  // A name read from the mailbox never replaces an executive found on a page or in the registry.
  if (match && isMailboxReadName(match) && fallback && !isMailboxReadName(fallback)) return fallback;
  if (match) return match;
  const local = (email.split("@")[0] ?? "").toLowerCase();
  const m = /^([a-z]{2,})[._-]([a-z]{2,})$/.exec(local);
  const DEPT =
    /^(?:info|contact|admin|sales|support|service|services|ventes|vente|bureau|reception|accueil|hello|office|comptabilite|accounting|commande|commandes|orders|web|team|equipe|rh|hr|marketing|direction|general|clients?|client|soumission|estimating|estimation|projets?|achats?|facturation|billing|emploi|jobs|careers?|media|presse|quebec|montreal|laval|canada|no|noreply|reply)$/;
  if (m && !DEPT.test(m[1]!) && !DEPT.test(m[2]!) && !ROLE_LOCAL.test(m[1]!) && !ROLE_LOCAL.test(m[2]!)) {
    const cap = (x: string) => x[0]!.toUpperCase() + x.slice(1);
    return { name: `${cap(m[1]!)} ${cap(m[2]!)}`, title: null };
  }
  return fallback;
}

/** Strictly checks whether an email address actually matches a specific person's name. */
function emailMatchesPerson(email: string, person: { name: string }): boolean {
  const local = (email.split("@")[0] ?? "").toLowerCase();
  if (!local || ROLE_LOCAL.test(local.replace(/[._-].*$/, ""))) return false;
  const bare = local.replace(/[^a-z]/g, "");
  const parts = person.name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/\s+/)
    .map((x) => x.replace(/[^a-z]/g, ""))
    .filter((x) => x.length >= 2);
  if (parts.length === 0) return false;
  const lastName = parts[parts.length - 1]!;
  // r.provencher@ is not Jean Provencher: the first name / initial has to fit too.
  if (lastName.length >= 3 && bare.includes(lastName)) return localMatchesPerson(local, person.name);
  const firstName = parts[0]!;
  if (bare === `${firstName}${lastName}` || bare === `${firstName[0]}${lastName}` || bare === `${lastName}${firstName[0]}`) {
    return true;
  }
  return false;
}

export function isGenericRoleEmail(email: string | null | undefined): boolean {
  if (!email || !email.includes("@")) return false;
  const local = (email.split("@")[0] || "").toLowerCase();
  return /^(info|contact|admin|support|service|services|ventes|sales|reception|facturation|billing|inquiry|general|bureau|accueil|courriel|email)$/.test(
    local,
  );
}

/**
 * Higher tier = closer to a confirmed executive or verified company mailbox.
 * Executive-first hierarchy:
 *  6: Named executive on confirmed company domain (e.g. j.tremblay@company.com)
 *  5.5: Speculative executive pattern on company domain (first.last@domain)
 *  5: Named executive on public/ISP provider (e.g. j.tremblay@gmail.com)
 *  4.5: Company-matched mailbox on company's own domain
 *  4: Branded company mailbox on public/ISP provider (e.g. gourmandelice30@gmail.com)
 *  3.5: Role / department mailbox on company's own domain (info@, contact@)
 *  3: Institutional / educational mailbox (.edu, universities, CEGEPs, schools)
 *  2: Public web-scraped address or general mailbox
 *  1: Fallback address
 * -1: Drop / blocked platform address (LightInTheBox, AliExpress, Temu, Amazon, etc.)
 */
function candidateTier(
  email: string,
  origin: AssessContext["origin"],
  domain: string | null,
  people: { name: string }[],
  companyName?: string | null,
): number {
  const at = email.split("@");
  const local = at[0]?.toLowerCase() ?? "";
  const mailDomain = at[1]?.toLowerCase() ?? "";

  // Drop blocked / vendor platforms (never drop educational or ISP domains)
  if (!isFreeMailDomain(mailDomain) && !isEducationalDomain(mailDomain) && isBlockedSite(mailDomain)) {
    return -1;
  }

  const onOwn =
    !!domain &&
    (mailDomain === domain.toLowerCase() || mailDomain.endsWith(`.${domain.toLowerCase()}`) || sameBrandDomain(mailDomain, domain));
  // Hiring / press / investor desks: kept only when nothing else is published.
  if (isNotForOutreach(email)) return 1;
  const isPersonal = looksPersonal(email, people);
  const matchesCompany = Boolean(companyName && emailMatchesCompany(email, companyName));
  const isEdu = isEducationalDomain(mailDomain) || Boolean(companyName && isEducationalInstitution(companyName));

  // 1. Executive personal mailbox on own domain
  if (isPersonal && onOwn) return 6;

  // 2. Pattern candidate on own domain (e.g. first.last@domain)
  if (origin === "pattern" && onOwn) return 5.5;

  // 3. Named executive personal mailbox on public mail / Gmail
  if (isPersonal) return 5;

  // 4. Directly company-matched mailbox on own domain
  if (matchesCompany && onOwn) return 4.5;

  // 5. Directly company-matched mailbox on public mail / Gmail (e.g. gourmandelice30@gmail.com)
  if (matchesCompany) return 4;

  // 6. Role / generic mailbox on company's own domain (info@domain.com, contact@domain.com)
  if (onOwn) return 3.5;
  if (origin === "generic") return 3.5;

  // 7. Institutional / educational mailbox
  if (isEdu) return 3;

  // 8. Normal web-scraped email or own-domain unknown mailbox
  if (origin === "web" || origin === "own-domain") return 2;

  return 1;
}

function buildAdditionalExecutives(
  people: { name: string; title: string; email?: string | null; phone?: string | null }[],
  primaryName: string | null,
  primaryEmail: string | null,
  assessedEmails: { email: string; status: any; confidence: number }[],
  _domain: string | null,
  _companyPhone: string | null,
): AdditionalExecutive[] {
  // Track names and emails to avoid duplicates within this company
  const seenNames = new Set<string>();
  const seenEmails = new Set<string>();

  if (primaryName) seenNames.add(cleanPersonName(primaryName).toLowerCase());
  if (primaryEmail) seenEmails.add(primaryEmail.toLowerCase());

  const result: AdditionalExecutive[] = [];

  for (const person of people) {
    if (!person.name || person.name.trim().length < 2) continue;
    const cleanName = cleanPersonName(person.name);
    if (!isValidPersonName(cleanName)) continue;
    const norm = cleanName.toLowerCase();
    if (seenNames.has(norm)) continue;
    seenNames.add(norm);

    let email: string | null = null;
    let status: AdditionalExecutive["status"] = "Unverified";
    let confidence: number = 1;

    // 1. Direct email from person card (e.g. from DOM card extraction)
    if (person.email && !seenEmails.has(person.email.toLowerCase())) {
      email = person.email.toLowerCase();
      const checked = assessedEmails.find((a) => a.email && a.email.toLowerCase() === email);
      if (checked && checked.status === "Invalid") {
        email = null;
      } else if (checked) {
        status = checked.status;
        confidence = checked.confidence;
      } else {
        status = "Verified";
        confidence = 4;
      }
    }

    // 2. Check assessed emails that specifically match this person's name
    if (!email) {
      const matchedAssessed = assessedEmails.find(
        (a) =>
          a.email &&
          emailMatchesPerson(a.email, { name: cleanName }) &&
          a.status !== "Invalid" &&
          !seenEmails.has(a.email.toLowerCase()),
      );
      if (matchedAssessed) {
        email = matchedAssessed.email.toLowerCase();
        status = matchedAssessed.status;
        confidence = matchedAssessed.confidence;
      }
    }

    // No step 3: the system never builds an address from a name (first.last@domain).
    // An executive without a published mailbox is simply not stored as an extra row.

    // Only add this executive if they have a unique, publicly found email.
    // Never replicate the same email or company phone across multiple contacts
    if (email && !seenEmails.has(email.toLowerCase())) {
      seenEmails.add(email.toLowerCase());
      result.push({
        name: cleanName,
        title: person.title?.trim() || "Executive",
        email,
        phone: person.phone ?? null,
        confidence,
        status,
      });
    }
  }

  return result;
}

export async function enrichCompany(
  rowIn: {
    company_name: string;
    city: string | null;
    postal_code: string | null;
    neq: string | null;
    source_row?: Record<string, unknown>;
  },
  model: string,
  keys: Record<string, string | null>,
  targets: EnrichTargets,
  onStep: StepLogger = async () => {},
  signal?: AbortSignal,
): Promise<EnrichResult> {
  // Rows uploaded before their city column was recognised get it from the stored source row.
  const src = rowIn.source_row ?? {};
  const colMap = (targets.columnMap ?? null) as ColumnMap | null;
  const row = {
    ...rowIn,
    city: rowIn.city ?? cityFromSourceRow(src) ?? sourceValue(src, "city", colMap),
  };
  const clean = cleanCompanyName(row.company_name);
  const inputAddress = addressFromSourceRow(src) ?? sourceValue(src, "address", colMap);
  const inputActivity = activityFromSourceRow(src) ?? sourceValue(src, "activity", colMap);
  let inputTradeNames = tradeNamesFromSourceRow(src);
  if (!inputTradeNames.length) {
    const other = sourceValue(src, "tradeNames", colMap);
    if (other) inputTradeNames = other.split(";").map((x) => x.trim()).filter((x) => x.length > 1);
  }
  // contact, phone, email or website the uploaded file already gives (iCRIQ lists the president)
  const known = knownContactFromSourceRow(src, colMap);
  if (known.name || known.email || known.phone || known.website) {
    await onStep(
      `From the uploaded file: ${[
        known.name ? `contact ${known.name}${known.title ? ` (${known.title})` : ""}` : null,
        known.email ? `email ${known.email}` : null,
        known.phone ? `phone ${known.phone}` : null,
        known.website ? `website ${known.website}` : null,
      ]
        .filter(Boolean)
        .join(" · ")}`,
    );
  }

  // ---------- STAGE 1 — OSINT: search engines, socials, site crawl ----------
  await onStep(`OSINT search started · "${clean}" · ${targets.region ?? "Canada"}${row.city ? ` · ${row.city}` : ""}`);
  const { gatherEvidence } = await import("./osint.server");
  let evidence: Evidence = {
    domain: null,
    emails: [],
    phones: [],
    people: [],
    snippets: [],
    pagesScraped: 0,
    socials: {
      linkedin: null,
      facebook: null,
      instagram: null,
      google_maps: null,
    },
    patternCandidates: [],
    genericCandidates: [],
    trail: [],
    address: null,
    registryUrl: null,
    registryName: null,
    companyStatus: null,
    statusSources: [],
    statusConfirmations: 0,
    statusVotes: [],
    sourceUrls: [],
    rawExecutionSources: [],
  };
  // Batch option: a numbered company ("9123-4567 Québec inc.") with no trade name and
  // nothing in the file to start from has no name to search for: no search is spent on it.
  const skippedNumbered =
    targets.skipNumbered === true &&
    !targets.skipOsint &&
    isNumberedCompanyName(row.company_name) &&
    !inputTradeNames.length &&
    !known.website &&
    !known.email;
  if (skippedNumbered) {
    await onStep(
      `Skipped: "${row.company_name}" is a numbered company with no trade name in the file, so there is no name to search for (batch option "Skip numbered companies")`,
      "warn",
    );
  } else if (targets.skipOsint) {
    await onStep("AI-only mode — skipping OSINT crawling, asking the AI agent directly", "warn");
  } else {
  try {
    evidence = await gatherEvidence(
      {
        company_name: row.company_name,
        clean_name: clean,
        city: row.city,
        neq: row.neq,
        postal_code: row.postal_code,
        address: inputAddress ?? undefined,
        activity: inputActivity ?? undefined,
        trade_names: inputTradeNames,
        known_contact: known.name || known.website || known.phone ? { name: known.name, title: known.title, website: known.website, phone: known.phone } : undefined,
      },
      {
        registry: targets.registry,
        directories: targets.directories,
        linkedin: targets.linkedin,
        facebook: targets.facebook,
        domainGuess: targets.domainGuess,
        deepCrawl: targets.deepCrawl,
        serper: targets.serper,
        // Never guess addresses from names, whatever older batch settings say.
        patternEmails: false,
        institutionalFallback: targets.institutionalFallback === true,
        deadlineAt: targets.deadlineAt,
        keywords: targets.keywords,
        region: targets.region,
        countryLock: targets.countryLock,
        customSites: targets.customSites,
        allowGenericEmail: targets.allowGenericEmail,
        creditSaver: targets.creditSaver === true,
        signal,
      },
    );
  } catch (err) {
    await onStep(`OSINT crawl error: ${err instanceof Error ? err.message : String(err)}`, "warn");
  }
  }


  // What the file gave goes in as evidence: the named contact first (they are who the
  // batch is about), the file's email as a candidate that still gets verified, the file's
  // phone and website when the search found none.
  if (known.name) {
    const at = evidence.people.findIndex((p) => p.name.trim().toLowerCase() === known.name!.toLowerCase());
    const entry = at >= 0 ? evidence.people.splice(at, 1)[0]! : { name: known.name, title: known.title ?? "" };
    if (!entry.title && known.title) entry.title = known.title;
    evidence.people.unshift(entry);
  }
  if (known.email && !evidence.emails.some((e) => e.toLowerCase() === known.email)) {
    evidence.emails.unshift(known.email);
    if (known.name && !evidence.people[0]!.email) evidence.people[0]!.email = known.email;
  }
  if (known.phone && targets.phone !== false) {
    // The phone in the uploaded file is the main phone; numbers found on the web stay as alternates.
    const digits = known.phone.replace(/\D/g, "").slice(-10);
    const same = evidence.phones.findIndex((p) => p.replace(/\D/g, "").endsWith(digits));
    const filePhone = same >= 0 ? evidence.phones[same]! : known.phone;
    evidence.phones = [filePhone, ...evidence.phones.filter((_, i) => i !== same)];
  }
  if (known.website && !evidence.domain) evidence.domain = known.website;

  // Batch option: a chain / franchise site (subway.com, jeancoutu.com …) found for a company
  // whose own name does not carry that brand is the head office, not this company.
  // A website given in the uploaded file is always kept.
  if (
    targets.chainGuard === true &&
    evidence.domain &&
    evidence.domain !== known.website &&
    isChainSiteForOther(evidence.domain, [row.company_name, clean, ...inputTradeNames])
  ) {
    const chain = evidence.domain;
    const onChain = (e: string) => {
      const d = (e.split("@")[1] ?? "").toLowerCase();
      return d === chain || d.endsWith(`.${chain}`) || sameBrandDomain(d, chain);
    };
    const dropped = evidence.emails.filter(onChain);
    evidence.emails = evidence.emails.filter((e) => !onChain(e));
    for (const p of evidence.people) if (p.email && onChain(p.email)) p.email = null;
    evidence.domain = null;
    await onStep(
      `${chain} is a chain / franchise website, not this company's own site — not used${dropped.length ? ` (${dropped.length} address(es) on it dropped)` : ""} (batch option "Chain / franchise guard")`,
      "warn",
    );
  }

  if (!targets.skipOsint && !skippedNumbered)
    await onStep(
      `OSINT done · ${evidence.pagesScraped} pages · domain ${evidence.domain ?? "not found"} · ` +
        `${evidence.emails.length} email(s) · ${evidence.phones.length} phone(s) · ${evidence.people.length} people`,
      evidence.pagesScraped ? "info" : "warn",
    );
  // "F. Lagshiprome" from flagshiprome@, "C. Andidatures" from candidatures@: a
  // name read out of a department mailbox is not a person.
  {
    const before = evidence.people.length;
    evidence.people = evidence.people.filter(
      (p) => !(p.email && isNotForOutreach(p.email) && /^[A-Z]\.\s/.test(p.name)),
    );
    if (evidence.people.length < before)
      await onStep(`Dropped ${before - evidence.people.length} "person" read out of a hiring / press mailbox name`);
  }
  // One line per obstacle (captcha, firewall, HTTP error...), so a batch log shows what went wrong where.
  // The worker reports some twice (page log + trail): each is written once.
  for (const h of [...new Set((evidence.hurdles ?? []).map((x) => x.replace(/^worker:\s*/, "")))]) {
    await onStep(`Hurdle: ${h}`,/CAPTCHA|FAILED|Blocked|deadline/i.test(h) ? "warn" : "info");
  }
  if (evidence.trail.length) await onStep(`Sources: ${evidence.trail.join(" · ")}`);
  if (evidence.socials.linkedin) await onStep(`LinkedIn: ${evidence.socials.linkedin}`);
  if (evidence.socials.facebook) await onStep(`Facebook: ${evidence.socials.facebook}`);
  if (evidence.socials.instagram) await onStep(`Instagram: ${evidence.socials.instagram}`);
  if (evidence.socials.google_maps) await onStep(`Google Maps: ${evidence.socials.google_maps}`);
  if (evidence.registryUrl) await onStep(`Registry record: ${evidence.registryUrl}`);
  if (evidence.address) await onStep(`Address: ${evidence.address}`);

  // Log raw execution sources for detailed provenance
  if (evidence.rawExecutionSources && evidence.rawExecutionSources.length > 0) {
    for (const src of evidence.rawExecutionSources.slice(0, 10)) {
      if (src && typeof src === "object") {
        const url = (src as any).url ?? "unknown";
        const type = (src as any).selector ?? "general";
        const points = ((src as any).extraction_points ?? []).join(", ") || "general";
        const htmlPreview = (src as any).html_preview ? ` (HTML: ${(src as any).html_preview.slice(0, 300)})` : "";
        await onStep(`[RAW SOURCE] ${url} | Type: ${type} | Points: ${points}${htmlPreview}`);
      }
    }
  }

  // Legal status is opt-in and only kept when independent registry sources agree.
  const wantStatus = targets.companyStatus !== false;
  const statusConfirmed = Boolean(evidence.companyStatus) && evidence.statusConfirmations >= 1;
  if (wantStatus) {
    if (statusConfirmed) {
      await onStep(
        `Legal status: ${evidence.companyStatus} — confirmed by ${evidence.statusConfirmations} source(s): ${evidence.statusSources.join(", ")}`,
      );
    } else if (evidence.statusVotes.length) {
      await onStep(
        `Legal status left unknown — only a weak single mention (${evidence.statusVotes
          .map((v) => `${v.status}@${v.host}`)
          .slice(0, 3)
          .join(", ")}) and it was not corroborated`,
        "warn",
      );
    }
  }

  // Rate every page the data came from and derive one collective trust score.
  const references = buildReferences(
    [
      ...(evidence.sourceUrls ?? []),
      evidence.registryUrl,
      evidence.socials.linkedin,
      evidence.socials.facebook,
      evidence.socials.instagram,
      evidence.socials.google_maps,
      evidence.domain ? `https://${evidence.domain}` : null,
    ],
    evidence.domain,
  );
  const sourceScore = collectiveScore(references);
  const sourceMeta = {
    references,
    source_score: sourceScore,
    source_score_label: scoreLabel(sourceScore),
    // a short HTML preview per source is enough for the batch page (full pages were ~17 KB per record)
    extracted_sources: evidence.rawExecutionSources?.slice(0, 8).map((s) =>
      s && typeof s === "object" && typeof (s as { html_preview?: unknown }).html_preview === "string"
        ? { ...s, html_preview: (s as { html_preview: string }).html_preview.slice(0, 300) }
        : s,
    ),
    socials: evidence.socials,
  };
  if (references.length) {
    await onStep(
      `Source trust ${sourceScore}/100 (${scoreLabel(sourceScore)}) from ${references.length} reference(s): ${references
        .slice(0, 4)
        .map((r) => `${r.host} ${r.score}`)
        .join(", ")}`,
      sourceScore >= 70 ? "success" : "info",
    );
  }

  const extra = {
    address: targets.address === false ? null : (evidence.address ?? inputAddress),
    linkedin_url: evidence.socials.linkedin,
    facebook_url: evidence.socials.facebook,
    registry_url: evidence.registryUrl,
    company_status: wantStatus && statusConfirmed ? evidence.companyStatus : null,
  };


  const person = evidence.people[0] ?? null;
  if (person) await onStep(`Executive candidate: ${person.name}${person.title ? ` — ${person.title}` : ""}`);
  const corpus = [...evidence.snippets, ...evidence.emails];
  const DUMMY_EMAIL_PATTERNS = /^(?:name|user|email|yourname|sample|test|dummy|username|someone|first\.last|firstname\.lastname|john\.doe|johndoe|nom|prenom|utilisateur|courriel)@/i;
  const DUMMY_DOMAINS = /^(?:example\.(?:com|ca)|exemple\.(?:com|ca)|domaine\.(?:com|ca)|domain\.(?:com|ca)|placeholder\.com|test\.com|securityeye\.com|security\.com)$/i;

  // Drop platform/support/marketplace mailboxes (amazon.com, lightinthebox.com, wixpress.com…)
  // and template dummy placeholders (nom@exemple.com, support@securityeye.com…)
  const scrapedEmails = evidence.emails.filter((e) => {
    if (DUMMY_EMAIL_PATTERNS.test(e) || isPlaceholderEmail(e)) return false;
    if (/^(?:site-firewall|firewall|abuse|postmaster|hostmaster|mailer-daemon|dmca)@/i.test(e)) return false;
    const at = e.split("@");
    if (at.length !== 2) return false;
    const d = cleanDomain(at[1]) || (at[1]?.toLowerCase() ?? "");
    if (!d || DUMMY_DOMAINS.test(d)) return false;
    if (isVendorDomain(d)) return false;
    if (!isFreeMailDomain(d) && isBlockedSite(d)) return false;
    return true;
  });
  const droppedVendor = evidence.emails.length - scrapedEmails.length;
  if (droppedVendor > 0)
    await onStep(`Ignored ${droppedVendor} third-party platform address(es) found on scraped pages`, "warn");

  const ownDomainEmail =
    (evidence.domain
      ? scrapedEmails.find((e) => e.endsWith(`@${evidence.domain}`) || e.endsWith(`.${evidence.domain}`))
      : null) ?? null;
  const companyMatchedEmail =
    scrapedEmails.find((e) => emailMatchesCompany(e, row.company_name)) ?? null;
  const scrapedEmail = ownDomainEmail ?? companyMatchedEmail ?? scrapedEmails[0] ?? null;

  const baseCtx = {
    companyDomain: evidence.domain,
    companyName: row.company_name,
    personName: person?.name ?? null,
    corpus,
    otherPeople: evidence.people
      .filter((p) => p.name && p.name !== person?.name && !isMailboxReadName(p))
      .map((p) => p.name),
  };

  type Candidate = { email: string; origin: AssessContext["origin"]; source: string; tier: number };
  const raw: { email: string; origin: AssessContext["origin"]; source: string }[] = [];
  if (ownDomainEmail)
    raw.push({ email: ownDomainEmail, origin: "own-domain", source: `Company website (${evidence.domain})` });
  for (const e of scrapedEmails) {
    if (e !== ownDomainEmail) raw.push({ email: e, origin: "web", source: "Public web / directory / social" });
  }
  // Only addresses actually published somewhere are candidates. Name patterns
  // (first.last@domain) and assumed mailboxes (info@ / contact@domain) are never
  // generated: a published info@ / contact@ is already among the scraped emails.

  // Executive-first ordering: named-person mailboxes and company-branded mailboxes
  // are prioritized over generic catchalls, while third-party vendors are excluded.
  const candidates: Candidate[] = raw
    .map((c) => ({
      ...c,
      tier: candidateTier(c.email, c.origin, evidence.domain, evidence.people, row.company_name),
    }))
    .filter((c) => c.tier >= 0)
    .filter((c, i, arr) => arr.findIndex((o) => o.email.toLowerCase() === c.email.toLowerCase()) === i)
    .sort((a, b) => b.tier - a.tier);

  const STATUS_RANK = { Verified: 3, "MX Verified": 2, Unverified: 1, Invalid: 0 } as const;
  let best: { cand: Candidate; assessment: EmailAssessment } | null = null;
  const assessedEmails: { email: string; status: EmailAssessment["status"]; confidence: number; source: string }[] = [];
  const assessedPairs: { cand: Candidate; assessment: EmailAssessment }[] = [];
  const usable = (a: EmailAssessment) => a.status !== "Unverified" && a.confidence >= 3;

  for (const cand of candidates.slice(0, 8)) {
    // Stop paying for department mailboxes once a personal one already worked.
    if (cand.tier <= 1 && best && best.cand.tier >= 4 && best.assessment.status !== "Unverified") {
      await onStep(`Skipped ${cand.email} — an executive-level address was already confirmed`);
      continue;
    }
    const assessment = await assessEmail(cand.email, { ...baseCtx, origin: cand.origin }, signal);
    if (isNotForOutreach(cand.email) && assessment.status !== "Invalid") {
      assessment.confidence = Math.min(assessment.confidence, 2);
      // real and deliverable, but not counted among the verified outreach addresses
      if (assessment.status === "Verified") assessment.status = "MX Verified";
      assessment.signals["not_for_outreach"] = true;
      assessment.reasons.push("Hiring / press / investor / legal mailbox — real, but not the right door for outreach");
    }
    assessedEmails.push({ email: cand.email, status: assessment.status, confidence: assessment.confidence, source: cand.source });
    await onStep(
      `Verifying ${cand.email} (${cand.origin}, tier ${cand.tier}) → ${assessment.status} · score ${assessment.confidence}/5 · ${assessment.reasons.join("; ")}`,
      assessment.status === "Verified" ? "success" : assessment.status === "Invalid" ? "warn" : "info",
    );
    if (assessment.status === "Invalid") continue;
    assessedPairs.push({ cand, assessment });
    // A confirmed address (3/5 or more, not Unverified) always beats an unconfirmed one,
    // whatever its tier: info@bouty.com (4/5) wins over tim.duguay@eastlink.ca (2/5).
    const usableNow = usable(assessment);
    const usableBest = best ? usable(best.assessment) : false;
    const better =
      !best ||
      (usableNow && !usableBest) ||
      (usableNow === usableBest &&
        (cand.tier > best.cand.tier ||
          (cand.tier === best.cand.tier &&
            (STATUS_RANK[assessment.status] > STATUS_RANK[best.assessment.status] ||
              (STATUS_RANK[assessment.status] === STATUS_RANK[best.assessment.status] &&
                assessment.confidence > best.assessment.confidence)))));
    if (better) best = { cand, assessment };
    if (cand.tier >= 4 && assessment.status === "Verified" && assessment.confidence >= 5) break;
  }

  // dcastellanos@ belongs to someone known only from the address, while the registry or
  // the site names the real executive (Robbie Turcotte): the company's own info@ /
  // contact@, when it is just as confirmed, is the better door for that executive.
  if (best && person && !isMailboxReadName(person) && !emailMatchesPerson(best.cand.email, person)) {
    const owner = evidence.people.find((p) => emailMatchesPerson(best!.cand.email, p));
    if (owner && isMailboxReadName(owner)) {
      const dom = evidence.domain?.toLowerCase() ?? "";
      const current = best;
      const roleBox = assessedPairs.find(
        (x) =>
          x.cand.email !== current.cand.email &&
          isGenericRoleEmail(x.cand.email) &&
          !!dom &&
          (x.cand.email.toLowerCase().endsWith(`@${dom}`) || x.cand.email.toLowerCase().endsWith(`.${dom}`)) &&
          STATUS_RANK[x.assessment.status] >= STATUS_RANK[current.assessment.status] &&
          x.assessment.confidence >= current.assessment.confidence,
      );
      if (roleBox) {
        await onStep(
          `Using ${roleBox.cand.email} instead of ${current.cand.email}: that address belongs to ${owner.name} (a name read from the address), not to ${person.name}`,
        );
        best = roleBox;
      }
    }
  }

  // Batch option "Prefer the company's main mailbox": in big and multinational companies the
  // address found is often a staff member's in another office or country (katri.pehkonen@
  // for Wärtsilä Canada). When it is not the named executive's and the company's own
  // info@ / contact@ / ventes@ is just as confirmed, the main mailbox is used.
  if (
    targets.preferMainMailbox === true &&
    best &&
    !isGenericRoleEmail(best.cand.email) &&
    !(person && emailMatchesPerson(best.cand.email, person))
  ) {
    const current = best;
    const dom = evidence.domain?.toLowerCase() ?? "";
    const mainBox = assessedPairs.find((x) => {
      const d = (x.cand.email.split("@")[1] ?? "").toLowerCase();
      return (
        x.cand.email !== current.cand.email &&
        isGenericRoleEmail(x.cand.email) &&
        !!dom &&
        (d === dom || d.endsWith(`.${dom}`) || sameBrandDomain(d, dom)) &&
        usable(x.assessment) &&
        STATUS_RANK[x.assessment.status] >= STATUS_RANK[current.assessment.status] &&
        x.assessment.confidence >= current.assessment.confidence
      );
    });
    if (mainBox) {
      await onStep(
        `Using the company's main mailbox ${mainBox.cand.email} instead of ${current.cand.email}, which is not the named executive's${person ? ` (${person.name})` : ""} (batch option "Prefer the company's main mailbox")`,
      );
      best = mainBox;
    }
  }


  // ---------- STAGE 1b — Reverse cross-check (no AI) ----------
  // Take what OSINT found and search the web for that exact email / phone to
  // see which business it is actually attached to.
  const { reverseLookup } = await import("./osint.server");
  const companyRef = { name: row.company_name, neq: row.neq, domain: evidence.domain };
  let reverseEmail: Awaited<ReturnType<typeof reverseLookup>> | null = null;
  let phone = targets.phone === false ? null : (evidence.phones[0] ?? null);
  let reversePhone: Awaited<ReturnType<typeof reverseLookup>> | null = null;

  if (best) {
    await onStep(`Cross-checking ${best.cand.email} across the open web (reverse lookup)…`);
    try {
      reverseEmail = await reverseLookup(best.cand.email, "email", companyRef, signal);
      const a = best.assessment;
      a.signals["reverse_confirmations"] = reverseEmail.confirmations;
      a.signals["reverse_unrelated"] = reverseEmail.unrelated;
      if (reverseEmail.matched) {
        // A match with the target company wins outright: the same address also
        // showing up under unrelated businesses (shared agency / directory
        // spam) does not weaken a direct hit.
        a.confidence = Math.min(a.signals["not_for_outreach"] ? 2 : 5, a.confidence + (reverseEmail.confirmations >= 2 ? 2 : 1));
        if (a.status !== "Verified" && !a.signals["not_for_outreach"]) a.status = "Verified";
        a.reasons.push(
          `Reverse lookup: ${reverseEmail.confirmations} independent page(s) publish this address for this company${reverseEmail.sources.length ? ` (${reverseEmail.sources.join(", ")})` : ""}${reverseEmail.unrelated ? ` — also seen under ${reverseEmail.unrelated} unrelated listing(s), which does not disqualify it` : ""}`,
        );
        await onStep(
          `Reverse check passed → ${best.cand.email} confirmed for THIS company by ${reverseEmail.confirmations} source(s)${reverseEmail.sources.length ? `: ${reverseEmail.sources.join(", ")}` : ""}`,
          "success",
        );
      } else if (reverseEmail.conflicting) {
        a.confidence = Math.max(0, a.confidence - 1);
        if (a.status === "Verified") a.status = "MX Verified";
        a.reasons.push(
          "Reverse lookup: address is published online but only under other businesses — kept, flagged as unconfirmed",
        );
        await onStep(
          `Reverse check conflict → ${best.cand.email} appears only under other businesses (kept, flagged)`,
          "warn",
        );
      } else {
        a.reasons.push("Reverse lookup: no independent page links this address to the company");
        await onStep(`Reverse check inconclusive for ${best.cand.email}`, "warn");
      }
    } catch {
      await onStep("Reverse email check failed (network) — keeping original score", "warn");
    }
  }

  if (phone && !skippedNumbered) {
    try {
      reversePhone = await reverseLookup(phone, "phone", companyRef, signal);
      if (reversePhone.matched) {
        await onStep(
          `Phone ${phone} confirmed for this company by ${reversePhone.confirmations} source(s)${reversePhone.sources.length ? `: ${reversePhone.sources.join(", ")}` : ""}`,
          "success",
        );
      } else if (reversePhone.conflicting) {
        // Prefer an alternative number that is not tied to someone else, but
        // never leave the row phoneless just because of a shared listing.
        const alt = evidence.phones.slice(1).find(Boolean) ?? null;
        if (alt) {
          await onStep(`Phone ${phone} is listed for other businesses — trying ${alt} instead`, "warn");
          phone = alt;
        } else {
          await onStep(`Phone ${phone} also appears under other businesses — kept, flagged as unconfirmed`, "warn");
        }
      } else {
        await onStep(`Phone ${phone} kept, but no independent confirmation found`, "warn");
      }

    } catch {
      /* best effort */
    }
  }

  const aiMinScore = Math.max(0, Math.min(5, Number(targets.aiFallbackMinScore ?? 0) || 0));
  const chosenPerson = personForEmail(best?.cand.email ?? null, evidence.people, person);
  const hasExecutive = Boolean(chosenPerson?.name);

  // If OSINT only found a generic department mailbox (info@, contact@) without a named executive,
  // do NOT terminate early if AI fallback is enabled — escalate to discover the named decision-maker!
  const osintGoodEnough =
    !!best &&
    best.assessment.status !== "Unverified" &&
    best.assessment.confidence >= aiMinScore &&
    (hasExecutive || targets.useAiFallback === false);

  if (best && best.assessment.status !== "Unverified" && !osintGoodEnough) {
    if (!hasExecutive && targets.useAiFallback !== false) {
      await onStep(
        `OSINT found institutional mailbox (${best.cand.email}) without a named executive — escalating to AI to discover decision-maker`,
        "warn",
      );
    } else {
      await onStep(
        `OSINT score ${best.assessment.confidence}/5 is below the AI threshold (${aiMinScore}/5) — escalating to the AI agent`,
        "warn",
      );
    }
  }
  if (osintGoodEnough) {
    await onStep(
      `Accepted without AI: ${best!.cand.email} (${best!.assessment.status} · ${best!.assessment.confidence}/5 ≥ threshold ${aiMinScore}/5)${chosenPerson ? ` · Executive: ${chosenPerson.name}` : ""}`,
      "success",
    );

    const additional_executives = buildAdditionalExecutives(
      evidence.people,
      chosenPerson?.name ?? null,
      best!.cand.email,
      assessedEmails,
      targets.domain === false ? null : (evidence.domain ?? best!.cand.email.split("@")[1]!),
      phone,
    );

    return {
      executive_name: chosenPerson?.name ?? null,
      title: chosenPerson?.title ?? null,
      email: best!.cand.email,
      phone,
      domain: targets.domain === false ? null : (evidence.domain ?? best!.cand.email.split("@")[1]!),
      verification_status: best!.assessment.status,
      confidence: best!.assessment.confidence,
      source: `${best!.cand.source} · ${evidence.trail.join("; ") || "search"}`,
      email_type: best!.assessment.email_type,
      verification_details: {
        ...sourceMeta,
        signals: best!.assessment.signals,
        reasons: best!.assessment.reasons,
        reverse_email: reverseEmail ?? undefined,
        reverse_phone: reversePhone ?? undefined,
        alternate_emails: assessedEmails
          .filter((item) => item.email !== best?.cand.email && item.status !== "Invalid")
          .sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status] || b.confidence - a.confidence)
          .slice(0, 9),
      },
      additional_executives,
      ...extra,
    };
  }


  // ---------- STAGE 2 — AI fallback, grounded on the OSINT evidence ----------
  /** What OSINT alone found, as a saved record. `aiNote` = why the AI was not used. */
  const osintOnlyResult = async (aiNote?: string): Promise<EnrichResult> => {
    const mx = evidence.domain ? await hasMx(evidence.domain, signal) : false;
    const chosenPerson = personForEmail(best?.cand.email ?? null, evidence.people, person);
    const primaryEmail = best?.cand.email ?? null;

    const additional_executives = buildAdditionalExecutives(
      evidence.people,
      chosenPerson?.name ?? null,
      primaryEmail,
      assessedEmails,
      targets.domain === false ? null : evidence.domain,
      phone,
    );
    const baseReasons = best ? best.assessment.reasons : ["No email discovered by OSINT"];
    return {
      executive_name: chosenPerson?.name ?? null,
      title: chosenPerson?.title ?? null,
      email: primaryEmail,
      phone,
      domain: targets.domain === false ? null : evidence.domain,
      verification_status: best ? best.assessment.status : "Unverified",
      confidence: best ? best.assessment.confidence : mx ? 1 : 0,
      source: aiNote
        ? `OSINT only — AI unavailable: ${aiNote} (${evidence.trail.join("; ") || "no signals"})`
        : `OSINT only (${evidence.trail.join("; ") || "no signals"})`,
      email_type: best?.assessment.email_type ?? "unknown",
      verification_details: {
        ...sourceMeta,
        ...(best ? { signals: best.assessment.signals } : {}),
        reasons: aiNote ? [...baseReasons, `AI not used: ${aiNote} — this is the OSINT result alone`] : baseReasons,
        ...(best
          ? { alternate_emails: assessedEmails.filter((item) => item.email !== best?.cand.email && item.status !== "Invalid").slice(0, 9) }
          : {}),
        ...(aiNote ? { ai_unavailable: aiNote } : {}),
      },
      additional_executives,
      ...extra,
    };
  };

  /** One line: what OSINT has for this company, for the log and a failed row's error. */
  const osintFindings = (): string => {
    const bits: string[] = [];
    if (best) bits.push(`email ${best.cand.email} (${best.assessment.status} · ${best.assessment.confidence}/5)`);
    const invalid = assessedEmails.filter((a) => a.status === "Invalid").map((a) => a.email);
    if (!best && invalid.length) bits.push(`email ${invalid[0]} found but its domain cannot receive mail`);
    if (evidence.domain) bits.push(`website ${evidence.domain}`);
    if (phone) bits.push(`phone ${phone}`);
    if (person?.name) bits.push(`executive ${person.name}${person.title ? ` (${person.title})` : ""}`);
    if (evidence.address) bits.push(`address ${evidence.address}`);
    if (evidence.socials.google_maps) bits.push("map listing");
    bits.push(`${evidence.pagesScraped} page(s) read`);
    return bits.join(" · ");
  };

  /**
   * The AI cannot be used for this row: apply the batch's choice.
   * Returns the record to save, or throws a PermanentRowError (no retries).
   */
  const aiUnavailable = async (reason: string): Promise<EnrichResult> => {
    const policy = targets.aiUnavailable ?? "auto";
    const found = osintFindings();
    const usable = Boolean(best) || Boolean(phone && (evidence.domain || evidence.socials.google_maps || evidence.address));
    if (policy === "save" || (policy === "auto" && usable)) {
      await onStep(
        `AI unavailable (${reason}) — keeping the OSINT result${policy === "auto" ? " (it has usable details)" : ""}: ${found}`,
        "warn",
      );
      return osintOnlyResult(reason);
    }
    const why = !best
      ? "no published email address that can receive mail was found"
      : "the batch is set to keep nothing without the AI";
    await onStep(`AI unavailable (${reason}) — record not kept. OSINT found: ${found}. Not for outreach: ${why}`, "error");
    throw new PermanentRowError(`AI unavailable: ${reason} · OSINT found: ${found} · Not for outreach: ${why}`);
  };

  if (targets.useAiFallback === false) {
    await onStep("AI fallback disabled — returning OSINT-only result", "warn");
    return osintOnlyResult();
  }
  if (skippedNumbered) return osintOnlyResult();

  // A key that was refused a few minutes ago will be refused again: do not
  // spend the live web sweep (paid search credits) on a call that cannot work.
  {
    const down = aiDown.get(aiKeyId(model, keys));
    if (down && down.until > Date.now()) return aiUnavailable(`${down.reason} — known from an earlier record`);
  }

  const need = [
    targets.email !== false && "email",
    targets.phone !== false && "phone",
    targets.domain !== false && "domain",
  ]
    .filter(Boolean)
    .join(", ");

  const header = `Company: ${clean}
Legal name: ${row.company_name}
${inputTradeNames.length ? `Known trade names (REQ / DBA): ${inputTradeNames.join(", ")}\n` : ""}${inputActivity ? `Official economic activity (REQ): ${inputActivity}\n` : ""}NEQ: ${row.neq ?? "unknown"}
City: ${row.city ?? "Quebec"}
Postal code: ${row.postal_code ?? "unknown"}
Country: Canada
Needed: ${need}`;

  const guessBases = domainGuesses(clean);

  // ---- Live web sweep: always search the open web right before calling the model,
  // so even AI-only mode and empty scrapes get fresh internet facts in the prompt.
  const { webSearch } = await import("./osint.server");
  const city = row.city ?? "Québec";
  const searchName = inputTradeNames[0] || clean;
  const queries = [
    `"${clean}" ${city} Québec`,
    inputTradeNames.length ? `"${inputTradeNames[0]}" ${city} Québec` : null,
    `"${searchName}" (président OR propriétaire OR directeur OR dentiste OR direction OR fondat OR ceo)`,
    `"${searchName}" ${city} téléphone adresse contact`,
    `"${searchName}" courriel OR email OR contact`,
    `"${searchName}" site officiel OR website`,
    row.neq ? `"${row.neq}" ${clean} dirigeants OR administrateurs` : `"${searchName}" pagesjaunes OR canada411 OR linkedin`,
  ].filter((q): q is string => Boolean(q));
  let liveLinks: string[] = [];
  let liveSnippets: string[] = [];
  try {
    const results = await Promise.all(
      queries.map((q) => webSearch(q).catch(() => ({ links: [], snippets: [] }))),
    );
    liveLinks = dedupeList(results.flatMap((r) => r.links), 12);
    liveSnippets = dedupeList(results.flatMap((r) => r.snippets), 40);
  } catch {
    /* search is best effort */
  }
  // ---- Map listings (like the Google Maps side panel): business name, address, phone, website.
  const mapLines = await mapListings(clean, row.city, row.postal_code).catch(() => [] as string[]);
  await onStep(
    `Live web sweep for the AI: ${liveLinks.length} link(s), ${liveSnippets.length} snippet(s), ${mapLines.length} map listing(s)`,
    liveLinks.length || mapLines.length ? "info" : "warn",
  );
  const mapBlock = mapLines.length ? `\nMAP LISTINGS (business listing on maps — trust phone/address/website if the name matches):\n${mapLines.join("\n")}` : "";
  const liveBlock = liveLinks.length || liveSnippets.length || mapLines.length
    ? `LIVE WEB SEARCH (run seconds ago — highest priority, use it over your memory):${mapBlock}
Pages (URLs only, cheap — use these as leads; 12 max): ${liveLinks.join(" | ") || "none"}
Extracts (short samples from the most relevant pages):
${sampleSnippets(liveSnippets, clean, 1100) || "none"}`
    : `LIVE WEB SEARCH: the search engines and maps returned nothing for this company.`;


  const prompt = targets.skipOsint
    ? `${header}

${liveBlock}

No pages were deep-scraped for this row (AI-only mode).
Priority order: (1) the live web search above, (2) any other public record you know of this
company — its own website, Pages Jaunes / Canada411, RBQ / CMEQ / VériBât licence pages, the
Quebec enterprise register, LinkedIn, Facebook.
If the company's site no longer exists online, still report the last public details you know
and say so in "source".
Likely own-domain shapes to consider: ${guessBases.join(", ")} (with .ca / .com / .qc.ca).
Fill every field you genuinely know; use null only for the ones you do not.
Never return a value belonging to a marketplace, hosting provider or unrelated business.`
    : `${header}

${liveBlock}

DEEP SCRAPE EVIDENCE (may be noisy or incomplete):
Likely domain: ${evidence.domain ?? "unknown"}
Registry: ${evidence.registryUrl ?? "none"} ${evidence.registryName ?? ""}
Scraper trail (${evidence.pagesScraped} pages): ${evidence.trail.slice(0, 8).join(" | ") || "none"}
Address: ${evidence.address ?? "unknown"}
LinkedIn: ${evidence.socials.linkedin ?? "none"} | Facebook: ${evidence.socials.facebook ?? "none"} | Instagram: ${evidence.socials.instagram ?? "none"} | Maps: ${evidence.socials.google_maps ?? "none"}
Emails found: ${dedupeList(scrapedEmails, 8).join(", ") || "none"}
Phones found: ${dedupeList(evidence.phones, 5).join(", ") || "none"}
People found: ${evidence.people.slice(0, 5).map((p) => `${p.name} (${p.title})`).join("; ") || "none"}
Page extracts (most relevant only):
${sampleSnippets(evidence.snippets, clean) || "none"}

TASK: research ${clean} (${row.city ?? "Quebec"}) YOURSELF, independently, as if nothing had been
found — use the live search results and everything you know (its own site, Pages Jaunes,
Canada411, RBQ/CMEQ, Registraire des entreprises, LinkedIn, Facebook, Google Maps listing).
The scrape block above is only what OSINT already has; do not just repeat or summarise it.
Return your OWN best values. For each field: if your value is more accurate/specific than the
OSINT one, return yours; if OSINT's is correct, return it; if neither is reliable, null.
Accuracy over completeness — never guess or return a value tied to another business, hosting
provider, marketplace or cookie tool. Name the website even if unsure of the email.
Likely own-domain shapes: ${guessBases.join(", ")} (with .ca / .com / .qc.ca).`;


  await onStep(
    `No corroborated email from OSINT — asking AI (${model}) on the scraped evidence` +
      (targets.aiPrompt ? ` · your prompt "${targets.aiPromptName ?? "custom"}"` : ""),
    "warn",
  );
  let ai: Record<string, unknown>;
  try {
    ai = await callModel(model, keys, prompt, signal, buildSystemPrompt(targets.aiPrompt));
  } catch (err) {
    if (signal?.aborted) throw err;
    const c = classifyAiError(err);
    // "skip" keeps the earlier behaviour for rate limits and odd errors: the
    // batch pauses (429) or the row is retried. A refused key never fixes itself.
    if ((targets.aiUnavailable ?? "auto") === "skip" && (err instanceof BlockedError || c.kind === "other" || c.kind === "rate"))
      throw err;
    if (c.kind === "key" || c.kind === "credits") aiDown.set(aiKeyId(model, keys), { until: Date.now() + AI_DOWN_MS, reason: c.reason });
    await onStep(`AI error: ${err instanceof Error ? err.message.slice(0, 200) : String(err)} → ${c.reason}`, "error");
    return aiUnavailable(c.reason);
  }
  const aiText = (field: string): string | null => {
    const v = ai[field];
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };

  // Every text this row has actually seen on public pages. An address the AI
  // returns is only kept when it is literally published in one of them (or
  // later confirmed by the reverse lookup) — the system never invents emails.
  const publishedText = [...corpus, ...liveSnippets, ...mapLines].join("\n").toLowerCase();
  const isPublished = (addr: string | null | undefined) =>
    Boolean(addr && publishedText.includes(addr.toLowerCase()));

  const aiPeopleRaw = Array.isArray(ai["people"]) ? (ai["people"] as any[]) : [];
  for (const ap of aiPeopleRaw) {
    if (ap && typeof ap.name === "string" && ap.name.trim()) {
      const cleanName = cleanPersonName(ap.name);
      if (isValidPersonName(cleanName) && !isInstitutionalName(cleanName)) {
        if (!evidence.people.some((ep) => ep.name.toLowerCase() === cleanName.toLowerCase())) {
          const apEmail = typeof ap.email === "string" ? ap.email.trim().toLowerCase() : "";
          if (apEmail && !isPublished(apEmail)) {
            await onStep(`AI listed ${apEmail} for ${cleanName}, but no scraped page publishes it — address discarded`, "warn");
          }
          evidence.people.push({
            name: cleanName,
            title: typeof ap.title === "string" ? ap.title.trim() : "Executive",
            email: apEmail && isPublished(apEmail) ? apEmail : undefined,
            phone: typeof ap.phone === "string" ? ap.phone.trim() : undefined,
          });
        }
      }
    }
  }

  const rawAiEmail = aiText("email")?.toLowerCase() ?? null;
  let aiEmail = rawAiEmail && !isVendorDomain(rawAiEmail.split("@")[1] ?? "") ? rawAiEmail : null;
  if (rawAiEmail && !aiEmail)
    await onStep(`AI returned a third-party platform address (${rawAiEmail}) — rejected`, "warn");
  const aiDomain =
    (aiText("domain") ?? aiText("website"))
      ?.toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "")
      .replace(/^www\./, "") || null;

  // AI-directed scraping: if the model names a website the scraper never read,
  // go read it now and take contact details straight from that site.
  let siteFound: { pages: number; emails: string[]; phones: string[]; address: string | null } | null = null;
  if (aiDomain && !isVendorDomain(aiDomain) && aiDomain !== evidence.domain) {
    const { scrapeProposedSite } = await import("./osint.server");
    siteFound = await scrapeProposedSite(aiDomain, row.postal_code ?? null, signal, {
      phone: known.phone,
      postal: row.postal_code ?? null,
      city: row.city,
      name: clean,
    }).catch(() => null);
    await onStep(
      siteFound?.pages
        ? `Read AI-suggested site ${aiDomain}: ${siteFound.emails.length} email(s), ${siteFound.phones.length} phone(s)${siteFound.address ? ", address" : ""}`
        : `AI-suggested site ${aiDomain} could not be opened or does not show this company (name, phone, postal code or city)`,
      siteFound?.pages ? "info" : "warn",
    );
    if (siteFound?.emails.length && (!aiEmail || !siteFound.emails.includes(aiEmail))) aiEmail = siteFound.emails[0]!;
  }
  const siteConfirmsAi = Boolean(siteFound?.pages);
  let email = scrapedEmail || aiEmail || best?.cand.email || null;
  /** True when the address exists only because the AI said so (no page publishes it). */
  const aiOnly = Boolean(
    email &&
      email === aiEmail &&
      email !== scrapedEmail &&
      !siteFound?.emails.includes(email) &&
      !isPublished(email),
  );
  let aiEmailDiscarded = false;

  // The company's own domain is only what OSINT or the model asserted — never
  // the domain of the proposed mailbox, which would self-confirm any address.
  // An AI-named site counts only when it opened and showed this company.
  const companyDomain = evidence.domain || (isVendorDomain(aiDomain) || !siteConfirmsAi ? null : aiDomain);
  let domain = companyDomain || (email?.includes("@") ? email.split("@")[1]! : null);

  let verification: EnrichResult["verification_status"] = "Unverified";
  let confidence = 0;
  let emailType: EnrichResult["email_type"] = "unknown";
  let details: Record<string, unknown> = { reasons: ["No email produced"] };

  if (email) {
    if (best && email.toLowerCase() === best.cand.email.toLowerCase()) {
      verification = best.assessment.status;
      confidence = best.assessment.confidence;
      emailType = best.assessment.email_type;
      details = { signals: best.assessment.signals, reasons: best.assessment.reasons };
      await onStep(`Retained verified OSINT email ${email} (${verification} · ${confidence}/5)`, "success");
    } else {
      const assessment = await assessEmail(email, {
        ...baseCtx,
        companyDomain,
        origin: aiOnly ? "ai" : "web",
      }, signal);
      verification = assessment.status;
      confidence = assessment.confidence;
      emailType = assessment.email_type;
      details = { signals: assessment.signals, reasons: assessment.reasons };
      await onStep(
        `AI proposed ${email} → ${assessment.status} · score ${assessment.confidence}/5 · ${assessment.reasons.join("; ")}`,
        assessment.status === "Invalid" ? "warn" : "info",
      );
      // Never trust an AI address without an independent web trace.
      if (assessment.status !== "Invalid") {
        try {
          const rev = await reverseLookup(email, "email", { ...companyRef, domain: domain ?? evidence.domain }, signal);
          details = { ...details, reverse_email: rev };
          if (rev.matched) {
            confidence = Math.min(5, confidence + (rev.confirmations >= 2 ? 2 : 1));
            verification = "Verified";
            await onStep(`Reverse check confirmed AI email via ${rev.sources.join(", ") || "web search"}`, "success");
          } else if (aiOnly) {
            // The AI named an address that no public page shows for this company:
            // it may be invented, so it is never saved.
            aiEmailDiscarded = true;
            await onStep(
              rev.conflicting
                ? `AI email ${email} is only published for other businesses — discarded`
                : `AI email ${email} is not published on any page found for this company — discarded (emails are never generated)`,
              "warn",
            );
          } else if (rev.conflicting) {
            confidence = Math.max(0, confidence - 2);
            verification = "Unverified";
            await onStep("Reverse check: AI email is used by other businesses — downgraded", "warn");
          } else {
            await onStep("Reverse check: no public page links this email to this company", "warn");
          }
        } catch {
          if (aiOnly) {
            aiEmailDiscarded = true;
            await onStep(`AI email ${email} could not be confirmed on any public page — discarded`, "warn");
          }
        }
      }
    }

    if (aiEmailDiscarded) {
      // Do not keep a website that only came from the discarded address either.
      if (!companyDomain) domain = null;
      email = null;
      verification = "Unverified";
      emailType = "unknown";
      confidence = domain ? ((await hasMx(domain, signal)) ? 1 : 0) : 0;
      details = { ...details, discarded_ai_email: true, reasons: ["AI-proposed email discarded: not published on any public page"] };
    }
  } else if (domain) {
    const mx = await hasMx(domain, signal);
    confidence = mx ? 1 : 0;
    await onStep(`AI returned no email; domain ${domain} MX=${mx}`, "warn");
  }

  await onStep(
    `AI answer — domain ${aiDomain ?? "none"} · phone ${aiText("phone") ?? "none"} · address ${aiText("address") ?? "none"} · ${aiText("source") ?? "no source"}`,
  );

  const primaryExecutive = aiText("executive_name") ?? person?.name ?? (evidence.people[0]?.name ?? null);
  const primaryTitle = aiText("title") ?? person?.title ?? (evidence.people[0]?.title ?? null);
  if (primaryExecutive) {
    await onStep(`Executive candidate identified: ${primaryExecutive}${primaryTitle ? ` — ${primaryTitle}` : ""}`, "success");
  }
  const primaryExecutiveEmail = verification === "Invalid" ? null : email;
  const additional_executives = buildAdditionalExecutives(
    evidence.people,
    primaryExecutive,
    primaryExecutiveEmail,
    assessedEmails,
    targets.domain === false ? null : domain,
    phone ?? (targets.phone === false ? null : (siteFound?.phones[0] ?? aiText("phone"))),
  );

  return {
    ...extra,
    address:
      targets.address === false ? null : (evidence.address ?? siteFound?.address ?? aiText("address")),
    executive_name: primaryExecutive,
    title: primaryTitle,
    email: primaryExecutiveEmail,
    phone: phone ?? (targets.phone === false ? null : (siteFound?.phones[0] ?? aiText("phone"))),
    domain: targets.domain === false ? null : domain,
    verification_status: verification,
    confidence,
    source:
      email && email === scrapedEmail
        ? `OSINT scrape: ${evidence.domain ?? "web"}`
        : `AI (${model})${evidence.pagesScraped ? " + OSINT context" : ""}`,
    email_type: emailType,
    verification_details: { ...sourceMeta, ...details, ai_source: aiText("source") },
    additional_executives,
  };

}




/**
 * Errors that will not go away by retrying (bad data, constraint, missing
 * column…). Everything else — timeouts, connection resets, 5xx from the API
 * gateway under load — is retried with a short backoff.
 */
export function isPermanentDbError(error: any): boolean {
  const code = String(error?.code ?? "");
  return /^(22|23|42)/.test(code) || code === "PGRST204" || code === "PGRST116";
}

/**
 * Runs a Supabase write and retries transient failures, so a busy database
 * delays a save instead of silently losing it.
 */
export async function writeWithRetry(
  op: () => PromiseLike<{ error: any }>,
  attempts = 4,
): Promise<{ error: any }> {
  let last: { error: any } = { error: null };
  for (let i = 0; i < attempts; i++) {
    try {
      last = await op();
    } catch (err) {
      last = { error: err };
    }
    if (!last.error || isPermanentDbError(last.error)) return last;
    await new Promise((r) => setTimeout(r, 400 * 2 ** i));
  }
  return last;
}

async function log(db: AnySupabase, jobId: string, userId: string, message: string, level = "info") {
  await writeWithRetry(() => db.from("job_logs").insert({ job_id: jobId, user_id: userId, message: cleanDbText(message), level }), 3);
}

/**
 * Web-app mode: collects a wave's log lines and inserts them in bulk every
 * ~2 s (and once more at the end) instead of one database write per line.
 * Every line keeps the exact time it was written, so the batch page and the
 * TXT export show the same order as before — at ~1/20th of the writes.
 */
function createBufferedJobLog(db: AnySupabase, jobId: string, userId: string, flushMs = 2000) {
  const pending: { job_id: string; user_id: string; message: string; level: string; created_at: string }[] = [];
  let flushing: Promise<void> | null = null;
  const flush = (): Promise<void> => {
    if (flushing) return flushing;
    flushing = (async () => {
      while (pending.length) {
        const chunk = pending.slice(0, 500);
        const { error } = await writeWithRetry(() => db.from("job_logs").insert(chunk), 4);
        if (error && !isPermanentDbError(error)) break; // keep the lines for the next flush
        pending.splice(0, chunk.length);
      }
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  };
  const timer = setInterval(() => void flush(), flushMs);
  return {
    write(message: string, level: string) {
      pending.push({ job_id: jobId, user_id: userId, message: cleanDbText(message), level, created_at: new Date().toISOString() });
      if (pending.length >= 400) void flush();
    },
    async close() {
      clearInterval(timer);
      await flush().catch(() => undefined);
      if (pending.length) await flush().catch(() => undefined);
    },
  };
}

export type RowOutcome = { valid: boolean; failed: boolean; blocked?: string };

export type RowRunContext = {
  db: AnySupabase;
  job: any;
  keys: Record<string, string | null>;
  rowTimeoutSeconds: number;
  /**
   * Where the row's log lines go. Default (in-app): one job_logs insert per
   * line. The dedicated runner passes a buffered writer that inserts in bulk.
   */
  writeLog?: (message: string, level: string) => Promise<void> | void;
  /**
   * True when the caller refreshes heartbeat_at itself (the runner does one
   * bulk update for every in-flight row), so the row writes none.
   */
  externalHeartbeat?: boolean;
};

/**
 * Enriches, guards and saves ONE claimed job_row. Shared by the in-app batch
 * processor (processJobBatch) and the dedicated runner (scripts/batch-runner.ts),
 * so both produce exactly the same contacts and the same per-record log lines.
 */
export async function processClaimedRow(ctx: RowRunContext, row: any): Promise<RowOutcome> {
  const { db, job, keys, rowTimeoutSeconds } = ctx;
  const jobId: string = job.id;
  const largeBatch = isLargeBatch(job);
  const emit = async (message: string, level = "info") => {
    if (ctx.writeLog) await ctx.writeLog(message, level); // the runner compacts its own database copy
    else {
      const stored = largeBatch ? compactLogLine(message) : message;
      if (stored !== null) await log(db, jobId, job.user_id, stored, level);
    }
  };
  const label = `[${row.row_index + 1}] ${cleanCompanyName(row.company_name)}`;
  // The 15 s interval below already keeps the row alive; per-step heartbeats
  // are throttled so a record costs one write per log line instead of two.
  let lastBeat = 0;
  const step: StepLogger = async (message, level = "info") => {
    const nowMs = Date.now();
    if (!ctx.externalHeartbeat && nowMs - lastBeat >= 10_000) {
      lastBeat = nowMs;
      await db.from("job_rows").update({ heartbeat_at: new Date(nowMs).toISOString() }).eq("id", row.id);
    }
    await emit(`${label} · ${message}`, level);
  };
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const abortController = new AbortController();
  const heartbeatHandle = ctx.externalHeartbeat
    ? undefined
    : setInterval(() => {
        void db.from("job_rows").update({ heartbeat_at: new Date().toISOString() }).eq("id", row.id);
      }, 15_000);
  try {
    await step(`Record picked up from queue · attempt ${row.attempts}/${MAX_ROW_ATTEMPTS} · deadline ${rowTimeoutSeconds}s`);
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        abortController.abort();
        reject(new Error(`Company deadline exceeded after ${rowTimeoutSeconds}s`));
      }, rowTimeoutSeconds * 1000);
    });
    const result = await Promise.race([
      enrichCompany(
        row,
        job.model,
        keys,
        { ...((job.targets ?? {}) as EnrichTargets), deadlineAt: Date.now() + rowTimeoutSeconds * 1000 },
        step,
        abortController.signal,
      ),
      timeout,
    ]);

    // ---- Institutional fallback (user-controlled, off by default) ------
    // A "Direction - <Company>" label is never invented unless the batch
    // asked for it, and it never comes with a generated email.
    const institutionalOn = (job.targets as EnrichTargets | null)?.institutionalFallback === true;
    if (result.executive_name && isInstitutionalName(result.executive_name) && !institutionalOn) {
      await step(`Removed placeholder contact "${result.executive_name}" (institutional fallback is off for this batch)`);
      result.executive_name = null;
      result.title = null;
    }
    if (result.additional_executives?.length && !institutionalOn) {
      result.additional_executives = result.additional_executives.filter((e) => !isInstitutionalName(e.name));
    }
    // ---- "Accept company main email" off: only a person's own address is kept ----
    if ((job.targets as EnrichTargets | null)?.allowGenericEmail === false) {
      if (result.email && isRoleMailbox(result.email)) {
        await step(`Company mailbox ${result.email} not kept: "Accept company main email" is off for this batch`);
        result.email = null;
        result.email_type = "unknown";
        result.verification_status = "Unverified";
      }
      if (result.additional_executives?.length) {
        result.additional_executives = result.additional_executives.map((e) =>
          e.email && isRoleMailbox(e.email) ? { ...e, email: null } : e,
        );
      }
    }
    if (institutionalOn && !result.executive_name && (result.domain || result.phone || result.email)) {
      result.executive_name = `Direction - ${cleanCompanyName(row.company_name)}`;
      result.title = "Direction / Contact Institutionnel";
      await step(
        `Institutional fallback: no named person found — saved as "${result.executive_name}" (label only, no email generated)`,
      );
    }

    // ---- Website / email post-processing guard ------------------------
    {
      const g = guardRow({ company_name: row.company_name, domain: result.domain, email: result.email });
      for (const n of g.notes) await step(n, "warn");
      let currentEmail = g.email;

      if (result.email && !currentEmail) {
        // The top candidate was rejected by guardRow (e.g. third-party platform).
        // Fall back to the next best candidate from alternate_emails!
        const alternates =
          (result.verification_details?.["alternate_emails"] as {
            email: string;
            status: any;
            confidence: number;
          }[]) ?? [];
        let fallbackFound = false;
        for (const alt of alternates) {
          const altGuard = guardRow({ company_name: row.company_name, domain: g.domain, email: alt.email });
          if (altGuard.email) {
            await step(
              `Primary address was filtered by guard; falling back to alternative: ${altGuard.email} (${alt.status} · score ${alt.confidence}/5)`,
              "info",
            );
            currentEmail = altGuard.email;
            result.verification_status = alt.status;
            result.confidence = alt.confidence;
            g.freeMail = altGuard.freeMail;
            fallbackFound = true;
            break;
          }
        }
        if (!fallbackFound) {
          result.verification_status = "Unverified";
          result.confidence = Math.min(result.confidence, 1);
        }
      }

      result.domain = g.domain;
      result.email = currentEmail;

      if (g.freeMail && result.email) {
        const matchesBiz = Boolean(
          (row.company_name && emailMatchesCompany(result.email, row.company_name)) ||
            (result.executive_name && looksPersonal(result.email, [{ name: result.executive_name }])),
        );
        // If the mailbox directly matches the Quebec company name or executive, allow full confidence
        if (!matchesBiz) {
          result.confidence = Math.min(result.confidence, 3);
        }
        result.verification_details = {
          ...(result.verification_details ?? {}),
          free_mail_contact: true,
          company_name_match: matchesBiz,
        };
      }
      if (result.domain) {
        const { data: sameSite } = await db
          .from("contacts")
          .select("company_name, phone")
          .eq("user_id", job.user_id)
          .eq("domain", result.domain)
          .neq("company_name", row.company_name)
          .limit(20);
        // Batch option "Chain / franchise guard": a site already saved for 2 or more other
        // companies is kept only when it carries this company's own name (or trade name).
        const chainGuardOn = (job.targets as EnrichTargets | null)?.chainGuard === true;
        const ownNames = [row.company_name, ...tradeNamesFromSourceRow(row.source_row ?? {})];
        const sharedTooWidely =
          chainGuardOn &&
          (sameSite?.length ?? 0) >= 2 &&
          !ownNames.some((n) => n && domainResemblesName(result.domain!, n));
        if (sharedTooWidely) {
          await step(
            `${result.domain} is already the website of ${sameSite!.length} other companies (${sameSite!
              .slice(0, 3)
              .map((s: { company_name: string | null }) => `"${s.company_name ?? ""}"`)
              .join(", ")}) and does not carry this company's name — dropped (batch option "Chain / franchise guard")`,
            "warn",
          );
        }
        if (
          sameSite?.length &&
          (sharedTooWidely || !sharedDomainAllowed(result.domain, row.company_name, sameSite, result.phone))
        ) {
          if (!sharedTooWidely)
            await step(
              `${result.domain} is already used by "${sameSite[0]!.company_name}" and matches neither company — dropped`,
              "warn",
            );
          const dropped = result.domain;
          result.verification_details = { ...(result.verification_details ?? {}), duplicate_domain: dropped };
          result.domain = null;
          if (result.email?.endsWith(`@${dropped}`)) {
            result.email = null;
            result.verification_status = "Unverified";
            result.confidence = Math.min(result.confidence, 1);
          }
        }
      }
    }

    // ---- Cross-row duplicate guard ------------------------------------
    // The same shared mailbox / switchboard often shows up for many
    // companies (mall directories, franchise pages, web agencies). Keep it
    // only for the first company it was proven for.
    if (result.email) {
      const { data: dupe } = await db
        .from("contacts")
        .select("company_name, email")
        .eq("user_id", job.user_id)
        .eq("email", result.email)
        .neq("company_name", row.company_name)
        .limit(1);
      const other = dupe?.[0];
      if (other) {
        await step(
          `${result.email} is already recorded for "${other.company_name}" — dropped as a shared/duplicate mailbox`,
          "warn",
        );
        result.verification_details = {
          ...(result.verification_details ?? {}),
          duplicate_of: other.company_name,
          duplicate_email: result.email,
        };
        result.email = null;
        result.verification_status = "Unverified";
        result.confidence = Math.min(result.confidence, 1);
      }
    }
    if (result.phone) {
      const { data: dupePhone } = await db
        .from("contacts")
        .select("company_name, phone")
        .eq("user_id", job.user_id)
        .eq("phone", result.phone)
        .neq("company_name", row.company_name)
        .limit(1);
      const otherPhone = dupePhone?.[0];
      if (otherPhone) {
        await step(
          `Phone ${result.phone} already belongs to "${otherPhone.company_name}" — dropped as duplicate`,
          "warn",
        );
        result.verification_details = {
          ...(result.verification_details ?? {}),
          duplicate_phone_of: otherPhone.company_name,
          duplicate_phone: result.phone,
        };
        result.phone = null;
      }
    }

    // "Invalid" describes an email address; a record without one is just unverified.
    if (!result.email && result.verification_status === "Invalid") result.verification_status = "Unverified";
    // No email and no website left (both dropped as wrong): nothing on the web is proven for it.
    if (!result.email && !result.domain && result.confidence > 0) {
      result.verification_details = { ...(result.verification_details ?? {}), score_before_domain_dropped: result.confidence };
      result.confidence = 0;
    }
    // ---- Ready for outreach? Said in words on every record ------------
    {
      const why: string[] = [];
      if (!result.email) why.push("no published email address");
      else {
        if (result.verification_status !== "Verified" && result.verification_status !== "MX Verified")
          why.push(`email is ${result.verification_status}`);
        if (result.confidence < 3) why.push(`score ${result.confidence}/5 is below 3/5`);
        if (isNotForOutreach(result.email)) why.push(`${result.email.split("@")[0]}@ is a hiring / press / investor mailbox`);
      }
      const aiNote = (result.verification_details as { ai_unavailable?: string } | null)?.ai_unavailable;
      if (aiNote && why.length) why.push(`the AI could not look further (${aiNote})`);
      const ready = why.length === 0;
      const note = ready ? "Ready for outreach" : `Not for outreach yet: ${why.join("; ")}`;
      result.verification_details = { ...(result.verification_details ?? {}), outreach_ready: ready, outreach_note: note };
      if (!ready) {
        const reasons = (result.verification_details as { reasons?: string[] }).reasons;
        result.verification_details = { ...result.verification_details, reasons: [...(Array.isArray(reasons) ? reasons : []), note] };
      }
      await step(note, ready ? "success" : "warn");
    }
    if (largeBatch && result.source && result.source.length > 1500) {
      result.source = `${result.source.slice(0, 1499)}…`; // full trail stays in the batch log
    }
    const contactRow = cleanForDb({
      user_id: job.user_id,
      job_id: jobId,
      neq: row.neq,
      company_name: row.company_name,
      city: row.city,
      postal_code: row.postal_code,
      source_row: (row as { source_row?: Record<string, string> }).source_row ?? {},

      executive_name: result.executive_name,
      title: result.title,
      email: result.email,
      phone: result.phone,
      domain: result.domain,
      verification_status: result.verification_status,
      confidence: result.confidence,
      source: result.source,
      address: result.address,
      linkedin_url: result.linkedin_url,
      facebook_url: result.facebook_url,
      registry_url: result.registry_url,
      company_status: result.company_status,
      email_type: result.email_type,
      verification_details: result.verification_details,
    });
    let { error: saveError } = await writeWithRetry(() => db.from("contacts").insert(contactRow));
    if (saveError && /unicode|escape sequence|invalid byte|character/i.test(String(saveError.message ?? saveError))) {
      // Something in the collected page details still cannot be stored: keep the record, drop the details.
      await step(`Database refused part of the details (${saveError.message ?? saveError}) — saving the record without them`, "warn");
      ({ error: saveError } = await writeWithRetry(() =>
        db.from("contacts").insert({ ...contactRow, source: (contactRow.source ?? "").slice(0, 500), verification_details: { reasons: (result.verification_details as { reasons?: string[] } | null)?.reasons ?? [] } as never }),
      ));
    }
    if (saveError) {
      // Throwing re-queues the row (up to the retry limit) instead of
      // marking it done with nothing saved.
      throw new Error(`Database could not save this record: ${saveError.message ?? String(saveError)}`);
    }

    // Store separate rows for any additional leadership executives discovered
    // Only when they have unique contact info (not just replications of the primary)
    const perCompanyRaw = Number((job.targets as EnrichTargets | null)?.contactsPerCompany);
    const contactsPerCompany = Number.isFinite(perCompanyRaw) && perCompanyRaw >= 1 ? Math.floor(perCompanyRaw) : 10;
    if (contactsPerCompany <= 1 && result.additional_executives?.length) {
      await step(
        `Single contact per company: ${result.additional_executives.length} other person(s) found but not saved`,
      );
    }
    if (contactsPerCompany > 1 && result.additional_executives && result.additional_executives.length > 0) {
      let extraSaved = 0;
      const seenEmailsForThisCompany = new Set<string>();
      // Track emails already stored for this company in this batch
      if (result.email) seenEmailsForThisCompany.add(result.email.toLowerCase());

      for (const exec of result.additional_executives.slice(0, 10)) {
        if (extraSaved >= contactsPerCompany - 1) break;
        if (!exec.name) continue;
        if (exec.name.trim().toLowerCase() === (result.executive_name ?? "").trim().toLowerCase()) continue;

        // Skip if this executive has an email that's already used by another contact in this company
        if (exec.email && seenEmailsForThisCompany.has(exec.email.toLowerCase())) {
          await step(
            `Skipping ${exec.name} - email ${exec.email} already assigned to another contact at ${row.company_name}`,
            "info",
          );
          continue;
        }

        // Skip duplicate email across rows - same guard check as primary
        if (exec.email) {
          const { data: dupe } = await db
            .from("contacts")
            .select("company_name, email")
            .eq("user_id", job.user_id)
            .eq("email", exec.email)
            .neq("company_name", row.company_name)
            .limit(1);
          const other = dupe?.[0];
          if (other) {
            await step(
              `Skipping ${exec.name} - email ${exec.email} already exists for "${other.company_name}" (cross-company duplicate)`,
              "info",
            );
            continue;
          }
        }

        // Skip duplicate phone across rows
        if (exec.phone) {
          const { data: dupePhone } = await db
            .from("contacts")
            .select("company_name, phone")
            .eq("user_id", job.user_id)
            .eq("phone", exec.phone)
            .neq("company_name", row.company_name)
            .limit(1);
          const otherPhone = dupePhone?.[0];
          if (otherPhone) {
            await step(
              `Skipping ${exec.name} - phone ${exec.phone} already exists for "${otherPhone.company_name}" (cross-company duplicate)`,
              "info",
            );
            continue;
          }
        }

        if (exec.email) seenEmailsForThisCompany.add(exec.email.toLowerCase());

        const { error: execSaveError } = await writeWithRetry(() => db.from("contacts").insert(cleanForDb({
          user_id: job.user_id,
          job_id: jobId,
          neq: row.neq,
          company_name: row.company_name,
          city: row.city,
          postal_code: row.postal_code,
          source_row: (row as { source_row?: Record<string, string> }).source_row ?? {},
          executive_name: exec.name,
          title: exec.title || result.title,
          email: exec.email,
          phone: exec.phone || null,
          domain: result.domain,
          verification_status: exec.status,
          confidence: exec.confidence,
          source: `${result.source} (Executive leadership)`,
          address: result.address,
          linkedin_url: result.linkedin_url,
          facebook_url: result.facebook_url,
          registry_url: result.registry_url,
          company_status: result.company_status,
          email_type: exec.email
            ? looksPersonal(exec.email, [{ name: exec.name }])
              ? "executive"
              : "company"
            : "unknown",
          verification_details: {
            ...(result.verification_details ?? {}),
            role_type: "leadership_team",
            primary_executive: result.executive_name,
          },
        })));
        if (execSaveError) {
          await step(`Could not save executive ${exec.name}: ${execSaveError.message ?? String(execSaveError)}`, "warn");
          continue;
        }
        extraSaved++;
      }
      if (extraSaved > 0) {
        await step(
          `Stored ${extraSaved} additional leadership executive row(s) for ${row.company_name}`,
          "info",
        );
      }
    }

    await writeWithRetry(() =>
      db
        .from("job_rows")
        .update({ status: "done", processed_at: new Date().toISOString(), error: null, heartbeat_at: new Date().toISOString() })
        .eq("id", row.id),
    );
    await step(
      `Saved → ${result.email ?? "no email"} · ${result.verification_status} · score ${result.confidence}/5`,
      result.verification_status === "Verified" || result.verification_status === "MX Verified"
        ? "success"
        : "warn",
    );

    return { valid: result.verification_status === "Verified" || result.verification_status === "MX Verified", failed: false };
  } catch (err) {
    if (err instanceof BlockedError) {
      await db.from("job_rows").update({ status: "queued", claimed_at: null, heartbeat_at: null }).eq("id", row.id);
      const paused = err.status === 429 ? "rate_limited" : "blocked";
      await db
        .from("batch_jobs")
        .update({
          status: "paused",
          paused_reason: paused,
          error: err.message,
          lease_until: null,
        })
        .eq("id", jobId);
      await emit(`Paused: ${err.message}`, "error");
      return { valid: false, failed: false, blocked: paused };
    }
    const message = err instanceof Error ? err.message : String(err);
    // Retrying cannot fix a refused AI key: fail now instead of searching 4 more times.
    const permanent = err instanceof PermanentRowError;
    const failed = permanent || (row.attempts ?? 1) >= MAX_ROW_ATTEMPTS;
    await writeWithRetry(() =>
      db
        .from("job_rows")
        .update({
          status: failed ? "failed" : "queued",
          error: message,
          claimed_at: null,
          heartbeat_at: null,
          ...(failed ? { processed_at: new Date().toISOString() } : {}),
        })
        .eq("id", row.id),
    );
    await emit(
      `${label} · ${message}${permanent ? " · not retried (retrying would not change it)" : failed ? " · retry limit reached" : " · queued for automatic retry"}`,
      failed ? "error" : "warn",
    );
    return { valid: false, failed };
  } finally {
    if (heartbeatHandle) clearInterval(heartbeatHandle);
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

/**
 * Rows processed at the same time for a job. The per-batch value chosen in
 * the front end (targets.parallelRows) wins; otherwise the Settings page value
 * (user_settings.batch_size); otherwise the system default.
 */
export function resolveParallelRows(job: any, settings: any, cap: number): number {
  const perBatch = Number((job?.targets as { parallelRows?: unknown } | null)?.parallelRows);
  const fromSettings = Number((settings as { batch_size?: number | null } | null)?.batch_size ?? DEFAULT_BATCH_SIZE);
  const wanted = Number.isInteger(perBatch) && perBatch >= 1 ? perBatch : fromSettings || DEFAULT_BATCH_SIZE;
  return Math.min(cap, Math.max(MIN_BATCH_SIZE, wanted));
}

/** Per-company deadline from the user's settings (same rule as before). */
export function resolveRowTimeoutSeconds(settings: any): number {
  const rawTimeout = Number(settings?.row_timeout_seconds);
  return Math.min(3600, Math.max(30, Number.isFinite(rawTimeout) && rawTimeout >= 180 ? rawTimeout : 240));
}

/** AI provider credentials of a user, in the shape enrichCompany expects. */
export async function loadProviderKeys(
  db: AnySupabase,
  userId: string,
  settings: any,
): Promise<Record<string, string | null>> {
  const keys = {
    gemini_key: settings?.gemini_key ?? null,
    perplexity_key: settings?.perplexity_key ?? null,
    openai_key: settings?.openai_key ?? null,
    anthropic_key: settings?.anthropic_key ?? null,
    custom_ai_key: (settings as Record<string, string | null> | null)?.["custom_ai_key"] ?? null,
    custom_ai_base_url: (settings as Record<string, string | null> | null)?.["custom_ai_base_url"] ?? null,
  } as Record<string, string | null>;

  // Credentials of every OpenAI-compatible service the user saved.
  const { data: savedServices } = await db.from("ai_services").select("id, base_url, api_key").eq("user_id", userId);
  for (const svc of (savedServices ?? []) as { id: string; base_url: string; api_key: string }[]) {
    keys[`svc:${svc.id}:url`] = svc.base_url;
    keys[`svc:${svc.id}:key`] = svc.api_key;
  }
  return keys;
}

const runnerCache = new Map<string, { at: number; online: boolean }>();

/**
 * True when a dedicated runner (scripts/batch-runner.ts) is alive and serves
 * this user. Missing table (migration not applied) or any error → false, so
 * in-app processing keeps working exactly as before.
 */
export async function isRunnerOnline(db: AnySupabase, userId: string, userWorkerUrl?: string | null): Promise<boolean> {
  const cacheKey = `${userId}|${userWorkerUrl ?? ""}`;
  const cached = runnerCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10_000) return cached.online;
  let online = false;
  try {
    const since = new Date(Date.now() - RUNNER_ONLINE_WINDOW_MS).toISOString();
    const { data, error } = await db
      .from("worker_runners")
      .select("id,user_id,meta")
      .eq("status", "online")
      .gt("last_seen", since)
      .or(`user_id.is.null,user_id.eq.${userId}`)
      .limit(20);
    online =
      !error && Array.isArray(data) && data.some((r: any) => runnerServesUser(r, userId, userWorkerUrl ?? null));
  } catch {
    online = false;
  }
  runnerCache.set(cacheKey, { at: Date.now(), online });
  return online;
}

/**
 * True when one of this user's dedicated runners has been seen in the last 12 hours,
 * even if it is not online right now: the user works with a runner.
 */
async function runnerSeenRecently(db: AnySupabase, userId: string, userWorkerUrl?: string | null): Promise<boolean> {
  try {
    const since = new Date(Date.now() - 12 * 3600_000).toISOString();
    const { data, error } = await db
      .from("worker_runners")
      .select("id,user_id,meta")
      .gt("last_seen", since)
      .or(`user_id.is.null,user_id.eq.${userId}`)
      .limit(20);
    return !error && Array.isArray(data) && data.some((r: any) => runnerServesUser(r, userId, userWorkerUrl ?? null));
  } catch {
    return false;
  }
}

/** How long a new batch waits for the user's runner before the web app processes it itself. */
const RUNNER_START_GRACE_MS = 3 * 60_000;

/**
 * Processes ONE bounded batch for a job. Safe to call concurrently:
 * a database lease makes extra callers exit immediately.
 */
export async function processJobBatch(
  db: AnySupabase,
  jobId: string,
): Promise<{ ok: boolean; reason?: string; processed: number; status: string }> {
  const { data: job } = await db.from("batch_jobs").select("*").eq("id", jobId).maybeSingle();
  if (!job) return { ok: false, reason: "not_found", processed: 0, status: "missing" };
  if (job.status !== "running") return { ok: true, reason: "not_running", processed: 0, status: job.status };

  // A dedicated runner (supercomputer / server, see osint-worker/README.md) is processing
  // the queue: the web app must not compete with it, otherwise every open tab
  // and the cron hook add a second stream of writes against the same database.
  const { data: settings } = await db
    .from("user_settings")
    .select("*")
    .eq("user_id", job.user_id)
    .maybeSingle();
  const ownWorkerUrl = (settings as { osint_worker_url?: string | null } | null)?.osint_worker_url ?? null;
  if (await isRunnerOnline(db, job.user_id, ownWorkerUrl)) {
    return { ok: true, reason: "runner", processed: 0, status: job.status };
  }
  // A batch started a few seconds before the runner: the web app took the first rows
  // without the worker and saved them nearly empty. When this user works with a
  // runner, a new batch waits a few minutes for it; after that the web app goes on
  // processing as before.
  const startedAt = job.started_at ? new Date(job.started_at).getTime() : 0;
  if (
    startedAt &&
    Date.now() - startedAt < RUNNER_START_GRACE_MS &&
    (await runnerSeenRecently(db, job.user_id, ownWorkerUrl))
  ) {
    return { ok: true, reason: "waiting_for_runner", processed: 0, status: job.status };
  }
  const batchSize = resolveParallelRows(job, settings, MAX_BATCH_SIZE);
  const rowTimeoutSeconds = resolveRowTimeoutSeconds(settings);

  // Recover rows abandoned by a crashed/timed-out invocation. They are retried
  // before new work, up to a fixed cap, so no CSV row is silently left behind.
  const staleBefore = new Date(Date.now() - (rowTimeoutSeconds + 45) * 1000).toISOString();
  const { data: recovered } = await db.rpc("recover_stale_job_rows", {
    p_job_id: jobId,
    p_stale_before: staleBefore,
    p_max_attempts: MAX_ROW_ATTEMPTS,
  });
  const recovery = Array.isArray(recovered) ? recovered[0] : recovered;
  if ((recovery?.requeued ?? 0) > 0 || (recovery?.failed ?? 0) > 0) {
    await log(
      db,
      jobId,
      job.user_id,
      `Recovery check · ${recovery?.requeued ?? 0} timed-out row(s) re-queued · ${recovery?.failed ?? 0} reached retry limit`,
      (recovery?.failed ?? 0) > 0 ? "warn" : "info",
    );
  }

  // Short single-flight lease covers one concurrent wave. Row claims remain
  // authoritative and stale claims are independently recoverable.
  const now = new Date();
  if (job.lease_until && new Date(job.lease_until) > now) {
    return { ok: true, reason: "leased", processed: 0, status: job.status };
  }
  const leaseUntil = new Date(now.getTime() + (rowTimeoutSeconds + 60) * 1000).toISOString();
  const { data: leased } = await db
    .from("batch_jobs")
    .update({ lease_until: leaseUntil })
    .eq("id", jobId)
    .eq("status", "running")
    .or(`lease_until.is.null,lease_until.lt.${now.toISOString()}`)
    .select("id")
    .maybeSingle();
  if (!leased) return { ok: true, reason: "leased", processed: 0, status: job.status };

  try {
    const keys = await loadProviderKeys(db, job.user_id, settings);



    const { setWorkerConfig } = await import("./osint.server");
    setWorkerConfig({
      url: (settings as { osint_worker_url?: string | null } | null)?.osint_worker_url ?? null,
      secret: (settings as { osint_worker_secret?: string | null } | null)?.osint_worker_secret ?? null,
    });


    const { data: rows, error: claimError } = await db.rpc("claim_job_rows", {
      p_job_id: jobId,
      p_limit: batchSize,
    });
    if (claimError) throw new Error(claimError.message);

    if (!rows || rows.length === 0) {
      const { count } = await db
        .from("job_rows")
        .select("id", { count: "exact", head: true })
        .eq("job_id", jobId)
        .in("status", ["queued", "processing"]);
      if (!count) {
        await db
          .from("batch_jobs")
          .update({ status: "completed", completed_at: new Date().toISOString(), lease_until: null })
          .eq("id", jobId);
        await log(db, jobId, job.user_id, "Batch completed.", "success");
        return { ok: true, processed: 0, status: "completed" };
      }
      await db.from("batch_jobs").update({ lease_until: null }).eq("id", jobId);
      return { ok: true, processed: 0, status: "running" };
    }

    const rowLog = createBufferedJobLog(db, jobId, job.user_id);
    const runRow = (row: any) =>
      processClaimedRow({ db, job, keys, rowTimeoutSeconds, writeLog: (m, l) => rowLog.write(m, l) }, row);

    const outcomes: { valid: boolean; failed: boolean; blocked?: string }[] = [];
    try {
      for (let i = 0; i < rows.length; i += batchSize) {
        outcomes.push(...(await Promise.all(rows.slice(i, i + batchSize).map(runRow))));
      }
    } finally {
      await rowLog.close();
    }
    const blocked = outcomes.find((outcome) => outcome.blocked);
    if (blocked?.blocked) {
      return { ok: false, reason: blocked.blocked, processed: 0, status: "paused" };
    }

    const { count: remaining } = await db
      .from("job_rows")
      .select("id", { count: "exact", head: true })
      .eq("job_id", jobId)
      .in("status", ["queued", "processing"]);

    const { count: finished } = await db
      .from("job_rows")
      .select("id", { count: "exact", head: true })
      .eq("job_id", jobId)
      .in("status", ["done", "failed"]);
    const { count: validCount } = await db
      .from("contacts")
      .select("id", { count: "exact", head: true })
      .eq("job_id", jobId)
      .in("verification_status", ["Verified", "MX Verified"]);
    const { count: failedCount } = await db
      .from("job_rows")
      .select("id", { count: "exact", head: true })
      .eq("job_id", jobId)
      .eq("status", "failed");
    const processedRows = finished ?? 0;
    const done = (remaining ?? 0) === 0;
    await db
      .from("batch_jobs")
      .update({
        processed_rows: processedRows,
        valid_emails: validCount ?? 0,
        invalid_count: failedCount ?? 0,
        lease_until: null,
        ...(done ? { status: "completed", completed_at: new Date().toISOString() } : {}),
      })
      .eq("id", jobId);
    if (done) await log(db, jobId, job.user_id, "Batch completed.", "success");

    return { ok: true, processed: rows.length, status: done ? "completed" : "running" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .from("batch_jobs")
      .update({ status: "paused", paused_reason: "error", error: message, lease_until: null })
      .eq("id", jobId);
    await log(db, jobId, job.user_id, `Worker error: ${message}`, "error");
    return { ok: false, reason: "error", processed: 0, status: "paused" };
  }
}

/** Picks up running jobs (used by the scheduled worker). */
export async function processDueJobs(db: AnySupabase, maxJobs = 3) {
  const { data: jobs } = await db
    .from("batch_jobs")
    .select("id")
    .eq("status", "running")
    .or(`lease_until.is.null,lease_until.lt.${new Date().toISOString()}`)
    .order("started_at", { ascending: true })
    .limit(maxJobs);
  const results = [];
  for (const job of jobs ?? []) {
    results.push({ job: job.id, ...(await processJobBatch(db, job.id)) });
  }
  return results;
}

/** Looks the business up on map listings: Google Places (if connected) then OpenStreetMap. Max 3 compact lines. */
async function mapListings(name: string, city: string | null, postal: string | null): Promise<string[]> {
  const q = [name, city, postal, "Québec, Canada"].filter(Boolean).join(", ");
  const out: string[] = [];
  const gk = process.env["GOOGLE_MAPS_API_KEY"];
  if (gk) {
    try {
      const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: {
          "X-Goog-Api-Key": gk,
          "Content-Type": "application/json",
          "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri",
        },
        body: JSON.stringify({ textQuery: q, regionCode: "CA", maxResultCount: 3 }),
        signal: AbortSignal.timeout(12_000),
      });
      if (r.ok) {
        const b = (await r.json()) as { places?: { displayName?: { text?: string }; formattedAddress?: string; nationalPhoneNumber?: string; websiteUri?: string }[] };
        for (const p of b.places ?? []) out.push(`Google Maps: ${p.displayName?.text ?? ""} | ${p.formattedAddress ?? ""} | ${p.nationalPhoneNumber ?? "no phone"} | ${p.websiteUri ?? "no site"}`);
      }
    } catch { /* best effort */ }
  }
  if (!out.length) {
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=3&countrycodes=ca&extratags=1&q=${encodeURIComponent(q)}`, {
        headers: { "User-Agent": "RECYC-Contact-OSINT/1.0 (research)" },
        signal: AbortSignal.timeout(10_000),
      });
      if (r.ok) {
        const b = (await r.json()) as { display_name?: string; extratags?: Record<string, string> }[];
        for (const p of b) {
          const t = p.extratags ?? {};
          out.push(`OpenStreetMap: ${p.display_name ?? ""} | ${t["phone"] ?? t["contact:phone"] ?? "no phone"} | ${t["website"] ?? t["contact:website"] ?? "no site"}`);
        }
      }
    } catch { /* best effort */ }
  }
  return out.slice(0, 3).map((l) => l.slice(0, 260));
}
