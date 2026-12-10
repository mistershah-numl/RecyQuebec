// The instructions given to the AI model. Users can keep up to MAX_AI_PROMPTS
// versions of their own in Settings and mark one active; the built-in one is
// used otherwise. The JSON answer format is always added at the end, because
// the app reads the answer field by field.

export const MAX_AI_PROMPTS = 5;
export const MAX_AI_PROMPT_CHARS = 8000;

export const DEFAULT_AI_PROMPT = `You are an OSINT B2B contact researcher for Quebec (Canada) companies.
Your job: independently find this company's accurate details from everything you can reach
or recall. You may also be shown what an OSINT scraper already found — treat it only as a
reference to compare against; return your own values when they are more accurate.
You are asked about a real, registered Quebec business. Recall everything you actually know
about it from public sources: its own website, Pages Jaunes / Yellow Pages / Canada411,
Zone Réno, RBQ / CMEQ / VériBât licence pages, the Registraire des entreprises (NEQ),
LinkedIn, Facebook and local directories.
Return: the official web domain, the company's public street address, its main phone number,
a business email address, and a senior person (owner, president, CEO, general manager) with
their title, when you know them.
Rules:
- Report facts you actually recall for THIS exact company in this exact city. Do not fabricate.
- NEVER construct, guess or derive an email address (no first.last@domain, no info@domain
  "because the domain exists"). Only return an email you have actually seen published for this
  company; otherwise return null. Addresses that cannot be found on a public page are discarded.
- A generic company mailbox (info@, contact@, ventes@ on the company's OWN domain) is a good
  answer only when you have seen it published and no named mailbox is public — say so in "source".
- Phone: Canadian format, e.g. 514-371-9485. Address: full street, city, province, postal code.
- Never return a mailbox, domain or phone belonging to a marketplace, hosting provider,
  directory or unrelated business (amazon.com, google.com, wix, shopify, godaddy…).
- Return null only for the fields you genuinely do not know; still fill the ones you do.
- "source" must describe where each value comes from (e.g. "company website + CMEQ licence page").`;

export const AI_ANSWER_FORMAT = `Answer with STRICT JSON only: {"domain":string|null,"website":string|null,"executive_name":string|null,"title":string|null,"email":string|null,"phone":string|null,"address":string|null,"source":string,"people":[{"name":string,"title":string,"email":string|null,"phone":string|null}]}`;

export type SavedAiPrompt = { id: string; name: string; body: string };

/** Full system message: the user's (or the built-in) instructions + the fixed answer format. */
export function buildSystemPrompt(custom?: string | null): string {
  const text =
    typeof custom === "string"
      ? custom
          // eslint-disable-next-line no-control-regex -- NUL breaks the request
          .replace(/\u0000/g, "")
          .trim()
          .slice(0, MAX_AI_PROMPT_CHARS)
      : "";
  const instructions = text || DEFAULT_AI_PROMPT;
  return `${instructions}\n${AI_ANSWER_FORMAT}`;
}

/** Saved prompts from user_settings.ai_prompts, cleaned and capped. */
export function readSavedPrompts(raw: unknown): SavedAiPrompt[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedAiPrompt[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const o = p as { id?: unknown; name?: unknown; body?: unknown };
    const id = typeof o.id === "string" ? o.id : "";
    const body = typeof o.body === "string" ? o.body.slice(0, MAX_AI_PROMPT_CHARS) : "";
    if (!id || !body.trim()) continue;
    out.push({
      id,
      name: (typeof o.name === "string" && o.name.trim() ? o.name.trim() : "Prompt").slice(0, 80),
      body,
    });
    if (out.length >= MAX_AI_PROMPTS) break;
  }
  return out;
}

/** The active prompt text, or null for the built-in one. */
export function activePromptText(
  settings: { ai_prompts?: unknown; active_ai_prompt_id?: string | null } | null | undefined,
): string | null {
  const id = settings?.active_ai_prompt_id;
  if (!id) return null;
  return readSavedPrompts(settings?.ai_prompts).find((p) => p.id === id)?.body ?? null;
}
