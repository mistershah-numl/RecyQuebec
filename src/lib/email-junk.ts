// Addresses that appear on web pages but are not anyone's mailbox: form
// placeholders ("jean.dupont@exemple.com", "votre@courriel.com"), script and
// image names that look like emails ("x@odata.type", "logo@2x.png") and cut
// pieces of words written with accents ("Expédition@" read as "dition@").

/** Matches an address only when it does not start in the middle of a word (accents included). */
export const EMAIL_IN_TEXT_RE =
  /(?<![\p{L}\p{N}._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/gu;

/**
 * Text taken from scripts keeps its escapes: "\ninfo@ykk.ca" reads as "ninfo@ykk.ca",
 * "\u003csales@x.com" as "u003csales@x.com". Turns them back into spaces first.
 */
export function unescapeForEmails(text: string): string {
  if (!text || (!text.includes("\\") && !/u00/i.test(text))) return text;
  return text
    .replace(/\\u0040/gi, "@")
    .replace(/\\[nrt]|\\?u00(?:3[ce]|22|27)|\\x3[ce]/gi, " ");
}

/** Drops a leftover escape in front of an address ("u003csales@x.com" -> "sales@x.com"). */
export function repairEscapedEmail(email: string): string {
  return email.replace(/^(?:u00(?:3c|3e|22|27))+(?=[a-z0-9])/i, "");
}

const PLACEHOLDER_DOMAIN =
  /^(?:e-?mail|courriel|example|exemple|domain|domaine|yourdomain|your-domain|votredomaine|votre-domaine|votresite|monsite|mysite|yoursite|website|siteweb|company|compagnie|entreprise|placeholder|test|sample|email-address|adresse)\.[a-z.]+$/;

const PLACEHOLDER_LOCAL =
  /^(?:jean\.?dupont|jdupont|john\.?doe|jane\.?doe|johndoe|janedoe|john\.?smith|first\.?last|firstname(?:\.?lastname)?|lastname|prenom(?:\.?nom)?|nom(?:\.?prenom)?|votre(?:\.?nom|\.?courriel|\.?email|adresse|nom|courriel|email)?|your(?:\.?name|\.?email|name|email)?|nom|name|user(?:name)?|utilisateur|test|testing|sample|exemple|example|someone|quelquun|xxx+|abc|demo|dummy)$/;

/** Last labels that belong to files and script properties, never to an email domain. */
const NOT_A_TLD = new Set([
  "type",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "avif",
  "bmp",
  "ico",
  "css",
  "js",
  "mjs",
  "json",
  "map",
  "html",
  "htm",
  "php",
  "asp",
  "aspx",
  "jsp",
  "xml",
  "pdf",
  "woff",
  "woff2",
  "ttf",
  "eot",
  "mp4",
  "webm",
  "mov",
  "min",
  "value",
  "length",
  "prototype",
  "name",
  "src",
  "href",
]);

export function isPlaceholderEmail(raw: string): boolean {
  const e = raw.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0 || at === e.length - 1) return true;
  const local = e.slice(0, at);
  const domain = e.slice(at + 1).replace(/\.+$/, "");
  const tld = domain.split(".").pop() ?? "";
  if (!/^[a-z]{2,24}$/.test(tld) || NOT_A_TLD.has(tld)) return true;
  if (/@\d+x\./.test(e)) return true; // logo@2x.png
  if (PLACEHOLDER_DOMAIN.test(domain)) return true;
  if (PLACEHOLDER_LOCAL.test(local)) return true;
  if (/^(?:votre|your|nom|prenom|firstname|lastname)[._-]/.test(local)) return true;
  return false;
}
