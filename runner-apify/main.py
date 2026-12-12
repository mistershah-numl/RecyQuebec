"""
RECYC contact worker. Runs on Windows, Linux or Colab.

Endpoints:
  GET  /            -> status
  GET  /health      -> status
  POST /render      -> load one page in Chromium (for JavaScript / Cloudflare sites)
  POST /osint       -> look up one company: website, emails, phones, people
  POST /verify      -> check an email or phone against a company
  POST /smtp/test   -> test the SMTP login
  POST /smtp/send   -> send one email

Run:
  uvicorn main:app --host 0.0.0.0 --port 8000
"""

import asyncio
import base64
import contextvars
import json
import os
import re
import smtplib
import socket
import ssl
import sys
import threading
import time
import unicodedata
from contextlib import asynccontextmanager, suppress
from email.message import EmailMessage
from email.utils import formataddr, make_msgid
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import parse_qs, quote, quote_plus, unquote, urljoin, urlparse

# Playwright needs the Proactor loop on Windows
if sys.platform == "win32":
    _orig_set_policy = asyncio.set_event_loop_policy

    def _force_proactor_policy(policy):
        if isinstance(policy, asyncio.WindowsSelectorEventLoopPolicy):
            return
        _orig_set_policy(policy)

    asyncio.set_event_loop_policy = _force_proactor_policy
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

import html2text
import httpx
from bs4 import BeautifulSoup
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field
from playwright.async_api import async_playwright

# ---------------------------------------------------------------- Configuration
WORKER_SECRET = os.environ.get("WORKER_SECRET", "shah")
HEADLESS = os.environ.get("HEADLESS", "1") != "0"
NAV_TIMEOUT = int(os.environ.get("NAV_TIMEOUT_MS", "18000"))
MAX_BROWSER_PAGES = max(1, min(8, int(os.environ.get("MAX_BROWSER_PAGES", "3"))))
RENDER_TIMEOUT = max(10, min(90, int(os.environ.get("RENDER_TIMEOUT_SECONDS", "35"))))
OSINT_TIMEOUT = max(30, min(300, int(os.environ.get("OSINT_TIMEOUT_SECONDS", "150"))))
SMTP_TIMEOUT = max(10, min(120, int(os.environ.get("SMTP_TIMEOUT_SECONDS", "30"))))
MAX_OSINT_BROWSER_FALLBACKS = max(0, min(6, int(os.environ.get("MAX_OSINT_BROWSER_FALLBACKS", "2"))))

# Optional search API keys
BRAVE_API_KEY = os.environ.get("BRAVE_API_KEY", "").strip()
GOOGLE_CSE_KEY = os.environ.get("GOOGLE_CSE_KEY", "").strip()
GOOGLE_CSE_CX = os.environ.get("GOOGLE_CSE_CX", "").strip()

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
UA_SEARCH = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0"

VALID_CANADIAN_AREA_CODES = {
    "418", "581", "367", "450", "579", "514", "438", "819", "873",
    "800", "888", "877", "866", "855", "844", "833",
    "204", "226", "236", "249", "250", "289", "306", "343", "403",
    "416", "431", "506", "519", "587", "604", "613", "639", "647",
    "705", "709", "778", "780", "782", "807", "825", "867", "902", "905"
}

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"(?<!\d)(?:\+?1[\s.\-]?)?\(?([2-9]\d{2})\)?[\s.\-]?(\d{3})[\s.\-]?(\d{4})(?!\d)")
EXEC_TITLE_RE = re.compile(
    r"\b(Président|Présidente|Directeur Général|Directrice Générale|DG|PDG|Fondateur|Fondatrice|Propriétaire|CEO|President|Owner|Directeur|Directrice|VP|Vice-Président|Vice-Présidente|Partner|Associé|Associée|Managing Director|General Manager|Principal|Executive Director|Administrateur|Administratrice|Leader|Dentiste|Chirurgien|Chirurgienne|Docteur|Docteure|Dr|Médecin|Avocat|Avocate|Notaire|Comptable|Gestionnaire|Secrétaire|Trésorier|Trésorière)\b",
    re.IGNORECASE,
)
LEGAL_SUFFIX_RE = re.compile(
    r"\b(INC|INCORPOREE|INCORPORÉE|LTEE|LTÉE|LIMITEE|LIMITÉE|CORP|CORPORATION|ENR|SENC|S\.E\.N\.C|SNC|CIE|COMPANY|CO)\b\.?",
    re.I,
)

GENERIC_PREFIXES = (
    "info@", "contact@", "admin@", "support@", "service@", "services@",
    "ventes@", "sales@", "reception@", "facturation@", "billing@", "inquiry@", "inquiries@",
    "direction@", "general@", "office@", "bureau@", "rh@", "hr@", "jobs@",
    "carrieres@", "careers@", "marketing@", "comptabilite@", "accounting@",
    "demande@", "demandes@", "quotes@", "soumission@", "soumissions@", "client@", "clients@",
    "order@", "commandes@", "dispatch@",
)

BAD_EMAIL_HINTS = (
    "example.com", "example.ca", "exemple.com", "exemple.ca", "sentry.io", "wixpress.com", "godaddy.com", "schema.org",
    "domain.com", "domain.ca", "domaine.com", "domaine.ca", "email.com", "company.com", "yourcompany.com", "yourdomain.com",
    "placeholder.com", "dummy.com", "test.com", ".png", ".jpg", ".jpeg", ".svg", ".webp", "@2x",
    "cloudflare.com", "protection", "privacy", "whoisguard", "securityeye.com", "security.com",
    "lightinthebox.com", "miniinthebox.com", "aliexpress.com", "alibaba.com",
    "temu.com", "shein.com", "wish.com", "dhgate.com", "myshopify.com", "shopify.com",
    "wikipedia.org", "wikimedia.org", "wikidata.org", "wiktionary.org",
)
BAD_HOSTS = (
    "duckduckgo.com", "google.", "bing.com", "yahoo.", "mojeek.com", "search.brave.com",
    "microsoft.", "msn.", "live.", "windows.", "wikipedia.org", "wikimedia.org", "wikidata.org",
    "wiktionary.org", "britannica.com", "ancestry.", "zonebourse.com", "thefreedictionary.com",
    "dictionary.com", "merriam-webster.com", "geni.com", "familysearch.org",
    "canada.ca", "gc.ca", "gouv.qc.ca", "quebec.ca",
    "tradingview.com", "marketwatch.com", "investing.com",
    "calculator.name", "calculateme.com", "coolconversion.com", "apkmirror.com",
    "zhihu.com", "uhrforum.de"
)

STATIC_ASSET_EXTENSIONS = (
    ".css", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
    ".woff", ".woff2", ".ttf", ".eot", ".webmanifest", ".map", ".js"
)

# Directories, review sites and ordering platforms: never a company's own website.
DIRECTORY_DOMAINS = (
    "restaurantguru.com", "yelp.com", "yelp.ca", "tripadvisor.com", "tripadvisor.ca",
    "yellowpages.ca", "pagesjaunes.ca", "canada411.ca", "goldbook.ca", "411.ca",
    "ubereats.com", "doordash.com", "skipthedishes.com", "grubhub.com",
    "restomontreal.ca", "restoenligne.ca", "tastet.ca",
    "mealkeyway.com", "toasttab.com", "chownow.com", "clover.com", "touchbistro.com",
    "menufy.com", "order.online", "getbento.com", "popmenu.com", "allmenus.com",
    "sirved.com", "menuism.com", "opentable.com", "opentable.ca", "resy.com",
    "cylex-canada.ca", "ourbis.ca", "kompass.com", "manta.com",
    "b2bhint.com", "opencorporates.com", "societe.com", "zoominfo.com",
    "crunchbase.com", "glassdoor.com", "indeed.com", "dnb.com",
    "can1business.com", "opengovca.com", "quebeccompanies.com",
    "bbb.org", "trustpilot.com", "foursquare.com",
)

CANADA_RE = re.compile(
    r"\b(canada|canadian|qu[ée]bec|quebec|montr[ée]al|montreal|ottawa|toronto|vancouver|calgary|"
    r"edmonton|winnipeg|halifax|saskatoon|regina|new brunswick|nova scotia|ontario|alberta|"
    r"british columbia|manitoba|saskatchewan|pei|newfoundland|yukon|nunavut|northwest territories|"
    r"laval|gatineau|longueuil|sherbrooke|saguenay|l[ée]vis|trois-rivi[èe]res|terrebonne|saint-jean-sur-richelieu|"
    r"brossard|repentigny|saint-j[ée]r[ôo]me|drummondville|granby|saint-hyacinthe|beloeil|joliette|victoriaville|"
    r"rimouski|chibougamau|rouyn-noranda|val-d'or|salaberry-de-valleyfield|shawinigan|"
    r"514|438|450|579|418|581|367|819|873|"
    r"[A-Z]\d[A-Z][ -]?\d[A-Z]\d)\b",
    re.IGNORECASE,
)
FOREIGN_LOCATION_RE = re.compile(
    r"\b(france|paris|lyon|marseille|belgique|belgium|suisse|switzerland|united kingdom|"
    r"royaume-uni|australia|australie|united states|[A-Z]{2}\s+\d{5}(?:-\d{4})?)\b",
    re.IGNORECASE,
)


def is_directory_host(host: str) -> bool:
    """Directory or review site?"""
    host = host.lower().replace("www.", "")
    return any(host == d or host.endswith("." + d) for d in DIRECTORY_DOMAINS)


def name_matches_host(company_name: str, trade_names: List[str], host: str) -> bool:
    """Does the host name look like the company name or one of its trade names?"""
    host = host.lower().replace("www.", "")
    base = host.split(".")[0].replace("-", "").replace("_", "")
    if not base or len(base) < 3:
        return False
    flat = host.replace(".", "").replace("-", "")
    all_names = [company_name] + list(trade_names)
    for name in all_names:
        clean = deaccent(LEGAL_SUFFIX_RE.sub(" ", name).strip().lower())
        token = clean.replace(" ", "")
        if not token or len(token) < 3:
            continue
        if flat.startswith(token[:8]) or token.startswith(base[:8]):
            return True
        if base in token or token in flat:
            return True
        head = token[:max(5, min(8, len(token)))]
        if base.startswith(head) or head.startswith(base[:6]):
            return True
        # single words: 'brises', 'ntetemuk'
        words = [w for w in re.split(r"[^a-z0-9]+", clean) if len(w) >= 4 and w not in ("centre", "groupe", "services", "solutions", "canada", "quebec")]
        for w in words:
            if w in base or (len(base) >= 5 and base in w):
                return True
        # initials: 'vdb' for 'val des brises'
        raw_words = [w for w in re.split(r"[^a-z0-9]+", clean) if w]
        for n in (3, 4):
            for i in range(len(raw_words) - n + 1):
                acr = "".join(w[0] for w in raw_words[i:i+n])
                if len(acr) >= 3 and acr in base:
                    return True
    return False


def dns_resolves(host: str) -> bool:
    """True if the name resolves in DNS."""
    if not host or "." not in host:
        return False
    try:
        socket.gethostbyname(host)
        return True
    except Exception:
        return False


GENERIC_BUSINESS_WORDS = {
    "centre", "clinique", "sante", "groupe", "compagnie", "cie", "corporation", "corp",
    "societe", "services", "service", "association", "fondation", "institut", "bureau",
    "atelier", "quebec", "canada", "radio", "media", "medias", "presse", "journal",
    "consultants", "consultant", "consulting", "construction", "transport", "transports",
    "plomberie", "electricite", "auto", "garage", "restaurant", "bar", "cafe", "hotel",
    "dentaire", "dentistes", "medical", "expert", "experts", "solution", "solutions",
    "gestion", "holding", "enterprises", "entreprises", "entreprise", "industries", "inc",
    "ltee", "ltd", "corp", "coop"
}


def guess_domains(name: str) -> List[str]:
    """A few name.ca / name.com guesses for the company name."""
    clean = deaccent(LEGAL_SUFFIX_RE.sub(" ", name).strip().lower())
    toks = [t for t in re.split(r"[^a-z0-9]+", clean) if len(t) >= 3 and t not in ("des", "les", "aux", "pour", "the", "and", "par", "inc", "ltee")]
    if not toks:
        return []
    bases = ["".join(toks), "-".join(toks)]
    distinctive_toks = [t for t in toks if t not in GENERIC_BUSINESS_WORDS]
    if distinctive_toks:
        bases.append("".join(distinctive_toks))
        bases.append("-".join(distinctive_toks))
        if len(distinctive_toks) == 1 and len(distinctive_toks[0]) >= 4:
            bases.append(distinctive_toks[0])
    if len(toks) >= 2:
        bases.append("".join(toks[:2]))
    if len(toks) >= 3:
        bases.append("".join(w[0] for w in toks))
    bases = [b for b in dict.fromkeys(bases) if 3 <= len(b) <= 30 and b not in GENERIC_BUSINESS_WORDS]
    out = []
    for b in bases:
        for tld in (".ca", ".com", ".qc.ca"):
            out.append(b + tld)
    return list(dict.fromkeys(out))[:10]


def extract_outbound_company_links(html: str, company_name: str, trade_names: List[str]) -> List[str]:
    """Links on a directory page that point to a site named like the company."""
    if not html:
        return []
    soup = BeautifulSoup(html, "html.parser")
    outbound: List[str] = []
    for a in soup.select("a[href]"):
        href = a.get("href", "")
        if not href.startswith("http"):
            continue
        host = urlparse(href).netloc.lower().replace("www.", "")
        if not host or "." not in host:
            continue
        if is_directory_host(host) or any(b in host for b in BAD_HOSTS):
            continue
        if any(s in host for s in ("facebook.com", "linkedin.com", "instagram.com", "twitter.com", "x.com", "youtube.com")):
            continue
        if name_matches_host(company_name, trade_names, host):
            if href not in outbound:
                outbound.append(href)
    return outbound[:5]


# playwright-stealth if installed
try:
    from playwright_stealth import Stealth
    _STEALTH_V2 = Stealth()
    _STEALTH_V1 = None
except Exception:
    _STEALTH_V2 = None
    try:
        from playwright_stealth import stealth_async as _STEALTH_V1
    except Exception:
        _STEALTH_V1 = None


# ---------------------------------------------------------------- Lifecycle & Server
async def launch_browser(app: FastAPI):
    if getattr(app.state, "pw", None) is None:
        app.state.pw = await async_playwright().start()
    return await app.state.pw.chromium.launch(
        headless=HEADLESS,
        args=[
            "--disable-blink-features=AutomationControlled",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--disable-http2",
        ],
        **browser_proxy_kw(),
    )


async def ensure_browser(app: FastAPI):
    if app.state.browser and app.state.browser.is_connected():
        return
    async with app.state.browser_lock:
        if app.state.browser and app.state.browser.is_connected():
            return
        with suppress(Exception):
            if app.state.browser:
                await app.state.browser.close()
        app.state.browser = await launch_browser(app)
        app.state.stats["restarts"] += 1


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.pw = None
    app.state.browser = None
    app.state.browser_lock = asyncio.Lock()
    app.state.lock = asyncio.Semaphore(MAX_BROWSER_PAGES)
    app.state.stats = {
        "active": 0, "queued": 0, "completed": 0, "failed": 0, "restarts": 0,
        "emails_sent": 0, "emails_failed": 0, "started_at": time.time(),
    }

    loop = asyncio.get_running_loop()
    previous_exception_handler = loop.get_exception_handler()

    def _playwright_exception_handler(event_loop, context):
        exc = context.get("exception")
        message = str(exc or context.get("message", ""))
        if "Target page, context or browser has been closed" in message or "net::ERR_ABORTED" in message:
            app.state.stats["cancelled_navigations"] = app.state.stats.get("cancelled_navigations", 0) + 1
            return
        if previous_exception_handler:
            previous_exception_handler(event_loop, context)
        else:
            event_loop.default_exception_handler(context)

    loop.set_exception_handler(_playwright_exception_handler)

    try:
        await ensure_browser(app)
        print("[STARTUP] Playwright Chromium browser initialized successfully.", flush=True)
    except Exception as e:
        print(f"[STARTUP] Warning: Playwright pre-launch warning ({e}). Will attempt on demand.", flush=True)

    print(f"[WORKER ONLINE] Auth secret: {'enabled' if WORKER_SECRET else 'none'}", flush=True)
    print(f"   Max browser workers: {MAX_BROWSER_PAGES} | Render timeout: {RENDER_TIMEOUT}s | OSINT timeout: {OSINT_TIMEOUT}s\n", flush=True)

    yield

    if app.state.browser:
        with suppress(Exception):
            await app.state.browser.close()
    if getattr(app.state, "pw", None):
        with suppress(Exception):
            await app.state.pw.stop()


app = FastAPI(title="RECYC-Contact-OSINT Worker", lifespan=lifespan)
app.state.pw = None
app.state.browser = None
app.state.browser_lock = asyncio.Lock()
app.state.lock = asyncio.Semaphore(MAX_BROWSER_PAGES)
app.state.stats = {
    "active": 0, "queued": 0, "completed": 0, "failed": 0, "restarts": 0,
    "emails_sent": 0, "emails_failed": 0, "started_at": time.time(),
}
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def verify_auth(secret: Optional[str]):
    if WORKER_SECRET and secret != WORKER_SECRET:
        raise HTTPException(status_code=401, detail="Unauthorized: invalid worker secret")


@app.get("/")
@app.get("/health")
async def health():
    return {
        "ok": True,
        "service": "recyc-osint-worker",
        "headless": HEADLESS,
        "stealth": _STEALTH_V2 is not None or _STEALTH_V1 is not None,
        "browser_connected": bool(app.state.browser and app.state.browser.is_connected()),
        "max_browser_pages": MAX_BROWSER_PAGES,
        "render_timeout_seconds": RENDER_TIMEOUT,
        "osint_timeout_seconds": OSINT_TIMEOUT,
        "smtp": True,
        **app.state.stats,
    }


# ---------------------------------------------------------------- /render Endpoint
class RenderIn(BaseModel):
    model_config = ConfigDict(extra="ignore")
    url: str
    wait_ms: int = 1200
    wait_selector: Optional[str] = None


@app.post("/render")
async def render(body: RenderIn, x_worker_secret: Optional[str] = Header(None)):
    verify_auth(x_worker_secret)
    app.state.stats["queued"] += 1
    t0 = time.time()
    print(f"[RENDER] Request received for: {body.url[:90]}", flush=True)
    try:
        res = await asyncio.wait_for(_render_impl(body), timeout=RENDER_TIMEOUT)
        dur = round((time.time() - t0) * 1000)
        if res.get("ok"):
            html_len = len(res.get("html", ""))
            print(f"[RENDER] Success: {body.url[:70]} ({html_len:,} chars in {dur}ms)", flush=True)
        else:
            print(f"[RENDER] Failed: {body.url[:70]} -> {res.get('error')}", flush=True)
        return res
    except asyncio.TimeoutError:
        app.state.stats["failed"] += 1
        print(f"⏱[RENDER] Timeout after {RENDER_TIMEOUT}s for: {body.url[:70]}", flush=True)
        return {"ok": False, "status": 0, "url": body.url, "error": f"render deadline exceeded ({RENDER_TIMEOUT}s)", "html": "", "text": ""}
    except Exception as e:
        app.state.stats["failed"] += 1
        print(f"[RENDER] Exception for {body.url[:70]}: {e}", flush=True)
        return {"ok": False, "status": 0, "url": body.url, "error": str(e), "html": "", "text": ""}
    finally:
        app.state.stats["queued"] = max(0, app.state.stats["queued"] - 1)


def is_search_engine_url(url: str) -> bool:
    u = url.lower()
    return any(h in u for h in ("search.brave.com", "search.yahoo.com", "ca.search.yahoo.com", "mojeek.com", "duckduckgo.com", "google.com/search", "bing.com/search"))


async def _render_impl(body: RenderIn):
    parsed = urlparse(body.url)
    host = (parsed.netloc or "").split(":")[0].lower().replace("www.", "")
    if host and not is_search_engine_url(body.url) and any(b in host for b in BAD_HOSTS):
        return {"ok": False, "status": 403, "url": body.url, "error": f"Bad host blocked: {host}", "html": "", "text": ""}

    parsed_path = parsed.path.lower()
    if any(parsed_path.endswith(ext) for ext in STATIC_ASSET_EXTENSIONS):
        return {"ok": False, "status": 200, "url": body.url, "error": "Static asset ignored", "html": "", "text": ""}

    if host and not is_search_engine_url(body.url) and not dns_resolves(host):
        return {"ok": False, "status": 0, "url": body.url, "error": "net::ERR_NAME_NOT_RESOLVED", "html": "", "text": ""}

    if is_search_engine_url(body.url):
        # search result pages: plain HTTP only
        try:
            async with httpx.AsyncClient(
                timeout=12,
                follow_redirects=True,
                **proxy_kw("search"),
                headers={"User-Agent": UA_SEARCH, "Accept-Language": "fr-CA,fr;q=0.9,en-CA;q=0.8"}
            ) as client:
                r = await client.get(body.url)
                html = unmask_cloudflare_emails(r.text)
                text = clean_html_to_markdown(html)
                app.state.stats["completed"] += 1
                return {"ok": r.status_code == 200, "status": r.status_code, "url": body.url, "html": html, "text": text}
        except Exception as e:
            app.state.stats["failed"] += 1
            return {"ok": False, "status": 0, "url": body.url, "error": str(e), "html": "", "text": ""}

    async with app.state.lock:
        app.state.stats["active"] += 1
        context = None
        page = None
        try:
            await ensure_browser(app)
            context = await app.state.browser.new_context(
                user_agent=UA,
                locale="en-CA",
                timezone_id="America/Toronto",
                viewport={"width": 1366, "height": 900},
                ignore_https_errors=True,
                extra_http_headers={
                    "Accept-Language": "en-CA,en;q=0.9,fr-CA;q=0.8,fr;q=0.7",
                    "Upgrade-Insecure-Requests": "1",
                },
            )
            page = await context.new_page()
            page.set_default_timeout(NAV_TIMEOUT)
            page.set_default_navigation_timeout(NAV_TIMEOUT)
            if _STEALTH_V2:
                await _STEALTH_V2.apply_stealth_async(page)
            elif _STEALTH_V1:
                await _STEALTH_V1(page)

            async def _block_media(route):
                req = route.request
                if req.resource_type in ("image", "media", "font"):
                    await route.abort()
                    return
                req_path = urlparse(req.url).path.lower()
                if any(req_path.endswith(ext) for ext in (".svg", ".ico", ".woff", ".woff2", ".ttf", ".webmanifest")):
                    await route.abort()
                    return
                await route.continue_()

            await page.route("**/*", _block_media)

            resp = await page.goto(body.url, wait_until="domcontentloaded", timeout=NAV_TIMEOUT)
            status = resp.status if resp else 0
            if status == 404:
                app.state.stats["completed"] += 1
                return {"ok": False, "status": 404, "url": page.url, "error": "Not Found (404)", "html": "", "text": ""}

            # wait for "checking your browser" pages (max ~3 s)
            for _ in range(4):
                html_check = await page.content()
                title_check = (await page.title()) or ""
                if ("Just a moment" not in title_check
                        and "cf-challenge" not in html_check
                        and "challenge-platform" not in html_check):
                    break
                await page.wait_for_timeout(800)

            # click "show email" / "afficher" buttons
            with suppress(Exception):
                await page.evaluate("""() => {
                    const targets = ['show email', 'show phone', 'reveal', 'afficher', 'voir le courriel', 'voir le numéro', 'contact'];
                    for (const el of document.querySelectorAll('button, a, span')) {
                        const txt = (el.innerText || '').toLowerCase().trim();
                        if (targets.some(t => txt === t || txt.startsWith(t))) {
                            try { el.click(); } catch (e) {}
                        }
                    }
                }""")

            if body.wait_selector:
                try:
                    await page.wait_for_selector(body.wait_selector, timeout=3000)
                except Exception:
                    pass

            await page.wait_for_timeout(min(body.wait_ms, 1200))
            html = unmask_cloudflare_emails(await page.content())
            text = clean_html_to_markdown(html)
            app.state.stats["completed"] += 1
            is_ok = (status < 400) or (len(html) > 500 and not any(h in html.lower() for h in ("cf-challenge", "challenge-platform", "just a moment...")))
            effective_status = 200 if (status >= 400 and is_ok) else status
            return {"ok": is_ok, "status": effective_status, "url": page.url, "html": html, "text": text}
        except asyncio.CancelledError:
            app.state.stats["failed"] += 1
            raise
        except Exception as e:
            app.state.stats["failed"] += 1
            return {"ok": False, "status": 0, "url": body.url, "error": str(e), "html": "", "text": ""}
        finally:
            if page:
                with suppress(Exception):
                    await page.unroute_all(behavior="wait")
                with suppress(Exception):
                    await asyncio.wait_for(page.close(), timeout=5)
            if context:
                with suppress(Exception):
                    await asyncio.wait_for(context.close(), timeout=5)
            app.state.stats["active"] = max(0, app.state.stats["active"] - 1)


async def _search_google_maps_impl(query: str) -> Dict[str, Any]:
    """Address, phone and website of the Google Maps place."""
    async with app.state.lock:
        context = None
        page = None
        try:
            await ensure_browser(app)
            context = await app.state.browser.new_context(
                user_agent=UA,
                locale="fr-CA",
                timezone_id="America/Toronto",
                viewport={"width": 1280, "height": 800},
                ignore_https_errors=True,
                extra_http_headers={"Accept-Language": "fr-CA,fr;q=0.9,en-CA;q=0.8"},
            )
            page = await context.new_page()
            page.set_default_timeout(14000)

            async def _block_media(route):
                req = route.request
                if req.resource_type in ("image", "media", "font"):
                    await route.abort()
                    return
                req_path = urlparse(req.url).path.lower()
                if any(req_path.endswith(ext) for ext in (".svg", ".ico", ".woff", ".woff2", ".ttf", ".webmanifest")):
                    await route.abort()
                    return
                await route.continue_()

            await page.route("**/*", _block_media)
            url = f"https://www.google.com/maps/search/{quote_plus(query)}/"
            await page.goto(url, wait_until="domcontentloaded", timeout=14000)
            await page.wait_for_timeout(2500)

            # cookie consent
            for consent_sel in [
                "button[aria-label*='Tout refuser']", "button[aria-label*='Reject all']",
                "button:has-text('Tout refuser')", "button:has-text('Reject all')",
                "button[aria-label*='Tout accepter']", "button[aria-label*='Accept all']",
                "button:has-text('Tout accepter')", "button:has-text('J\'accepte')",
            ]:
                try:
                    c_btn = page.locator(consent_sel).first
                    if await c_btn.count() > 0 and await c_btn.is_visible():
                        await c_btn.click(timeout=1500)
                        await page.wait_for_timeout(500)
                        break
                except Exception:
                    pass

            res: Dict[str, Any] = {"address": None, "phone": None, "website": None, "title": None, "html": ""}

            title = (await page.title()) or ""
            res["title"] = title.replace(" - Google Maps", "").replace(" - Google Maps", "").strip()

            # Address element
            addr_el = page.locator("button[data-item-id*='address'], [aria-label*='Address'], [aria-label*='Adresse']").first
            if await addr_el.count() > 0:
                txt = await addr_el.text_content() or await addr_el.get_attribute("aria-label")
                if txt:
                    cleaned_addr = re.sub(r"^[^\w\d]+", "", txt.strip()).strip()
                    res["address"] = cleaned_addr

            # Phone element
            phone_el = page.locator("button[data-item-id*='phone'], [aria-label*='Phone'], [aria-label*='Téléphone']").first
            if await phone_el.count() > 0:
                txt = await phone_el.text_content() or await phone_el.get_attribute("aria-label")
                if txt:
                    pm = PHONE_RE.search(txt)
                    if pm and pm.group(1) in VALID_CANADIAN_AREA_CODES:
                        res["phone"] = f"({pm.group(1)}) {pm.group(2)}-{pm.group(3)}"

            # Website element
            web_el = page.locator("a[data-item-id*='authority'], [aria-label*='Website'], [aria-label*='Site Web']").first
            if await web_el.count() > 0:
                txt = await web_el.get_attribute("href") or await web_el.text_content()
                if txt:
                    res["website"] = txt.strip()

            res["html"] = await page.content()
            return res
        except Exception as e:
            return {"address": None, "phone": None, "website": None, "title": None, "html": "", "error": str(e)}
        finally:
            if page:
                with suppress(Exception):
                    await page.unroute_all(behavior="wait")
                with suppress(Exception):
                    await asyncio.wait_for(page.close(), timeout=5)
            if context:
                with suppress(Exception):
                    await asyncio.wait_for(context.close(), timeout=5)


def decode_cloudflare_email(cf_hex: str) -> str:
    try:
        k = int(cf_hex[:2], 16)
        return "".join([chr(int(cf_hex[i:i+2], 16) ^ k) for i in range(2, len(cf_hex), 2)])
    except Exception:
        return ""


def unmask_cloudflare_emails(html: str) -> str:
    if not html or ("email-protection" not in html and "data-cfemail" not in html):
        return html
    html = re.sub(
        r'href=["\'](?:/cdn-cgi/l/email-protection#|#)([a-fA-F0-9]{4,})["\']',
        lambda m: f'href="mailto:{decode_cloudflare_email(m.group(1))}"' if decode_cloudflare_email(m.group(1)) else m.group(0),
        html,
    )
    html = re.sub(
        r'data-cfemail=["\']([a-fA-F0-9]{4,})["\'][^>]*>(?:\[email&#160;protected\]|\[email protected\])?<',
        lambda m: f'>{decode_cloudflare_email(m.group(1))}<' if decode_cloudflare_email(m.group(1)) else m.group(0),
        html,
    )
    return html


# ---------------------------------------------------------------- Page text
def clean_html_to_markdown(raw_html: str) -> str:
    """Page HTML -> readable text (Markdown)."""
    if not raw_html:
        return ""
    try:
        raw_html = unmask_cloudflare_emails(raw_html)
        soup = BeautifulSoup(raw_html, "html.parser")

        # drop scripts, menus, footers...
        for noise_tag in soup(["script", "style", "nav", "header", "footer", "aside", "noscript", "svg", "form"]):
            noise_tag.decompose()

        # keep only href / src
        for tag in soup.find_all(True):
            tag.attrs = {key: val for key, val in tag.attrs.items() if key in ["href", "src"]}

        
        converter = html2text.HTML2Text()
        converter.ignore_links = False
        converter.ignore_images = True
        converter.bypass_tables = False
        converter.body_width = 0

        return converter.handle(str(soup))
    except Exception:
        return BeautifulSoup(raw_html, "html.parser").get_text(" ", strip=True)


# ---------------------------------------------------------------- why a page could not be read
# Pages that are nothing but a bot check: these markers alone are enough.
CAPTCHA_STRONG = (
    ("Cloudflare browser check", ("<title>just a moment", "cf-browser-verification", "checking your browser before")),
    ("DataDome", ("captcha-delivery.com",)),
    ("PerimeterX / HUMAN", ("px-captcha", "_pxcaptcha")),
    ("Google 'unusual traffic'", ("our systems have detected unusual traffic",)),
)
# Also found on normal pages (contact-form captcha, Cloudflare scripts): they only count
# when the page has almost no readable text.
CAPTCHA_WEAK = (
    ("google reCAPTCHA", ("g-recaptcha", "recaptcha/api", "www.google.com/recaptcha")),
    ("hCaptcha", ("hcaptcha.com", "h-captcha")),
    ("Cloudflare Turnstile", ("challenges.cloudflare.com/turnstile", "cf-turnstile")),
    ("Cloudflare challenge", ("cf-challenge", "challenge-platform")),
    ("AWS WAF captcha", ("awswaf", "aws-waf-token")),
    ("Bing / Microsoft check", ("b_captcha", "verify you are a human")),
    ("generic captcha", ("captcha", "are you a robot", "êtes-vous un robot", "prove you're human")),
)
FIREWALL_MARKERS = (
    ("Akamai", ("errors.edgesuite.net", "reference&#32;&#35;", "access denied</h1>")),
    ("Imperva / Incapsula", ("incapsula incident", "_incapsula_resource")),
    ("Sucuri", ("sucuri website firewall", "sucuri.net")),
    ("Cloudflare block", ("attention required! | cloudflare", "cf-error-details", "sorry, you have been blocked")),
    ("site firewall", ("the requested url was rejected", "site-firewall@", "/blocked.html", "request rejected")),
)


def visible_text_length(html: str) -> int:
    body = re.sub(r"(?is)<(script|style|noscript|svg)[^>]*>.*?</\1>", " ", html[:200000])
    return len(re.sub(r"\s+", " ", re.sub(r"(?s)<[^>]+>", " ", body)).strip())


def captcha_kind(html: str) -> Optional[str]:
    """Name of the captcha / bot check shown INSTEAD of the page, if any."""
    if not html:
        return None
    low = html[:60000].lower()
    for name, marks in CAPTCHA_STRONG:
        if any(m in low for m in marks):
            return name
    weak = next((name for name, marks in CAPTCHA_WEAK if any(m in low for m in marks)), None)
    if weak and visible_text_length(html) < 600:
        return weak
    return None


def firewall_kind(html: str) -> Optional[str]:
    if not html:
        return None
    low = html[:20000].lower()
    for name, marks in FIREWALL_MARKERS:
        if any(m in low for m in marks):
            return name
    return None


HTTP_REASONS = {
    400: "bad request", 401: "login required", 402: "payment required", 403: "access forbidden (403)",
    404: "page not found (404)", 405: "method not allowed", 406: "not acceptable (bot filter)", 408: "server timeout",
    410: "page removed (410)", 429: "too many requests - rate limited (429)", 451: "blocked for legal reasons",
    500: "server error (500)", 502: "bad gateway (502)", 503: "site unavailable / overloaded (503)",
    504: "gateway timeout (504)", 520: "Cloudflare: origin error (520)", 521: "Cloudflare: site is down (521)",
    522: "Cloudflare: connection timed out (522)", 523: "Cloudflare: origin unreachable (523)",
    525: "Cloudflare: SSL handshake failed (525)", 526: "Cloudflare: invalid SSL certificate (526)",
}


def error_reason(e: Any) -> str:
    """Plain words for a network exception."""
    text = str(e) or e.__class__.__name__
    low = text.lower()
    if isinstance(e, httpx.ConnectTimeout) or "connecttimeout" in low:
        return "no answer from the server (connect timeout)"
    if isinstance(e, httpx.ReadTimeout) or isinstance(e, httpx.TimeoutException) or "timeout" in low:
        return "server too slow (timed out)"
    if "name_not_resolved" in low or "getaddrinfo" in low or "name or service not known" in low or "nodename" in low:
        return "domain does not exist (DNS)"
    if "ssl" in low or "certificate" in low or "cert_" in low:
        return f"SSL / certificate problem ({text[:80]})"
    if "connection refused" in low or "err_connection_refused" in low:
        return "connection refused"
    if "connection reset" in low or "err_connection_reset" in low or "remoteprotocolerror" in low:
        return "connection dropped by the server"
    if "too many redirects" in low or "err_too_many_redirects" in low:
        return "redirect loop"
    if "http2" in low or "err_http2" in low:
        return "HTTP/2 protocol error"
    if "static asset" in low:
        return "file, not a page (skipped)"
    if "bad host blocked" in low:
        return "host on the blocked list"
    if "render deadline" in low:
        return text
    return text[:120]


def page_hurdle(status: int, html: str, error: Any = None) -> Optional[str]:
    """Why this answer is not a usable page (None = usable)."""
    kind = captcha_kind(html or "")
    if kind:
        return f"CAPTCHA detected ({kind})"
    fw = firewall_kind(html or "")
    if fw:
        return f"blocked by firewall ({fw})"
    if error:
        return error_reason(error)
    if status and status >= 400:
        return HTTP_REASONS.get(status, f"HTTP error {status}")
    if not html:
        return "empty answer"
    if len(html) <= 200:
        return f"page almost empty ({len(html)} characters)"
    return None


_BLOCK_WORDS = ("forbidden", "403", "429", "captcha", "firewall", "rate limit", "too many requests", "blocked")


async def fetch_text(url: str, wait_ms: int = 900, allow_browser: bool = True) -> Dict[str, Any]:
    """The page, read directly through this company's proxy IP. When the site blocks that
    IP (403 / 429 / CAPTCHA / firewall), it is read once more through a new IP before the browser."""
    rotate = (WORKER_EXTRAS and APIFY_ROTATE and ACTIVE_PROXY and not PROXY_URL and proxy_kw("pages"))
    if not rotate:
        return await _fetch_text_once(url, wait_ms, allow_browser)
    first = await _fetch_text_once(url, wait_ms, allow_browser=False)
    if first.get("ok") or first.get("status") == 404:
        return first
    hurdle = str(first.get("hurdle") or "").lower()
    if any(w in hurdle for w in _BLOCK_WORDS):
        new_proxy_session()
        _apify_used["rotations"] += 1
        print(f"   [PROXY] {urlparse(url).netloc} blocked this IP ({first.get('hurdle')}) - trying a new Apify IP",
              flush=True)
        second = await _fetch_text_once(url, wait_ms, allow_browser=False)
        if second.get("ok") or second.get("status") == 404 or not allow_browser:
            return second
        first = second
    if not allow_browser:
        return first
    return await _fetch_text_browser(url, wait_ms, first.get("hurdle"))


async def _fetch_text_once(url: str, wait_ms: int = 900, allow_browser: bool = True) -> Dict[str, Any]:
    hurdle: Optional[str] = None
    try:
        async with httpx.AsyncClient(
            timeout=8, follow_redirects=True, verify=False, **proxy_kw("pages"),
            headers={"User-Agent": UA, "Accept-Language": "fr-CA,fr;q=0.9,en-CA;q=0.8"},
        ) as client:
            r = await client.get(url)
            if r.status_code == 404:
                return {"html": "", "url": str(r.url), "ok": False, "status": 404, "hurdle": HTTP_REASONS[404]}
            hurdle = page_hurdle(r.status_code, r.text)
            if r.status_code < 400 and len(r.text) > 200 and "Just a moment" not in r.text:
                return {"html": unmask_cloudflare_emails(r.text), "url": str(r.url), "ok": True, "status": r.status_code}
            # tiny page that only redirects with JavaScript / meta refresh (obox.group -> /fr)
            target = script_redirect_target(r.text, str(r.url)) if WORKER_EXTRAS and r.status_code < 400 else None
            if target:
                r2 = await client.get(target)
                if r2.status_code < 400 and len(r2.text) > 200 and "Just a moment" not in r2.text:
                    return {"html": unmask_cloudflare_emails(r2.text), "url": str(r2.url), "ok": True,
                            "status": r2.status_code}
                hurdle = page_hurdle(r2.status_code, r2.text)
    except Exception as e:
        hurdle = error_reason(e)
        proxy_check_error(e)
    if not allow_browser:
        return {"html": "", "url": url, "ok": False, "status": 0, "hurdle": hurdle or "no usable answer"}
    return await _fetch_text_browser(url, wait_ms, hurdle)


async def _fetch_text_browser(url: str, wait_ms: int, hurdle: Optional[str]) -> Dict[str, Any]:
    out = await render(RenderIn(url=url, wait_ms=wait_ms), x_worker_secret=WORKER_SECRET or None)
    status = out.get("status", 200 if out.get("ok") else 0)
    browser_hurdle = page_hurdle(status or 0, out.get("html", ""), out.get("error")) if not out.get("ok") \
        else (f"CAPTCHA detected ({captcha_kind(out.get('html', ''))})" if captcha_kind(out.get("html", "")) else None)
    return {
        "html": unmask_cloudflare_emails(out.get("html", "")),
        "url": out.get("url", url),
        "ok": out.get("ok", False),
        "status": status,
        "hurdle": browser_hurdle,
        "direct_hurdle": hurdle,
    }


_SCRIPT_REDIRECT_RE = re.compile(
    r"""(?:location\.href|window\.location(?:\.href)?|location\.replace|location\.assign)\s*(?:=|\()\s*["']([^"']+)["']"""
    r"""|<meta[^>]+http-equiv=["']?refresh["']?[^>]*?url=['"]?([^"'>\s]+)""",
    re.IGNORECASE,
)


def script_redirect_target(html: str, base_url: str) -> Optional[str]:
    if not html or len(html) > 3000:
        return None
    m = _SCRIPT_REDIRECT_RE.search(html)
    if not m:
        return None
    target = urljoin(base_url, (m.group(1) or m.group(2) or "").strip())
    return target if target.startswith("http") and target != base_url else None


def deaccent(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s.lower()) if unicodedata.category(c) != "Mn")


DUMMY_EMAIL_PREFIXES = (
    "name@", "user@", "email@", "yourname@", "sample@", "test@", "dummy@", "username@",
    "someone@", "first.last@", "firstname.lastname@", "john.doe@", "johndoe@",
    "nom@", "prenom@", "utilisateur@", "courriel@", "votre.nom@", "votrenom@", "client@"
)


def is_valid_email_syntax(e: str) -> bool:
    if not e or "@" not in e or len(e) > 80:
        return False
    local, dom = e.split("@", 1)
    if len(local) < 2 or len(dom) < 4 or "." not in dom:
        return False
    tld = dom.split(".")[-1]
    if len(tld) < 2 or len(tld) > 10 or not tld.isalpha():
        return False
    if len(local) == 1 and len(dom.split(".")[0]) <= 2:
        return False
    return True


def clean_emails(raw: List[str]) -> List[str]:
    seen, cleaned = set(), []
    for e in raw:
        e = e.strip().strip(".,;:)'\"").lower()
        if WORKER_EXTRAS:
            e = re.sub(r"^(?:u00(?:3c|3e|22|27))+(?=[a-z0-9])", "", e)  # "u003csales@x.com" -> "sales@x.com"
        if not is_valid_email_syntax(e):
            continue
        if any(b in e for b in BAD_EMAIL_HINTS) or e in seen:
            continue
        if any(e.startswith(p) for p in DUMMY_EMAIL_PREFIXES):
            continue
        if WORKER_EXTRAS and not extras_email_ok(e):
            continue
        seen.add(e)
        cleaned.append(e)
    return cleaned


def extract_valid_phones(text: str) -> List[str]:
    if not text:
        return []
    res = []
    seen = set()
    for m in PHONE_RE.finditer(text):
        area = m.group(1)
        if area in VALID_CANADIAN_AREA_CODES:
            formatted = f"({area}) {m.group(2)}-{m.group(3)}"
            if formatted not in seen:
                seen.add(formatted)
                res.append(formatted)
    return res


def clean_phones(raw: List[str]) -> List[str]:
    seen, cleaned = set(), []
    for item in raw:
        if not item or not isinstance(item, str):
            continue
        for p in extract_valid_phones(item):
            if p not in seen:
                seen.add(p)
                cleaned.append(p)
    return cleaned


def norm_phone(m) -> Optional[str]:
    if not m:
        return None
    area = m.group(1)
    if area not in VALID_CANADIAN_AREA_CODES:
        return None
    return f"({area}) {m.group(2)}-{m.group(3)}"


NON_NAME_WORDS = {
    "united", "states", "america", "americas", "china", "canada", "quebec", "montreal", "france",
    "paris", "europe", "asia", "pacific", "kingdom", "africa", "japan", "australia", "germany",
    "ireland", "scotland", "netherlands", "hong", "kong", "chancellor", "president", "director",
    "partner", "lead", "officer", "manager", "operations", "senior", "global", "regional", "country",
    "national", "appointed", "search", "about", "contact", "read", "view", "show", "refine", "explore",
    "useful", "terms", "policy", "privacy", "cookies", "legal", "copyright", "rights", "reserved",
    "open", "roles", "case", "studies", "insights", "services", "expertise", "people", "team",
    "executive", "board", "chair", "trust", "group", "holdings", "associates", "consultants",
    "as", "pro", "or", "for", "and", "the", "our", "votre", "notre", "equipe", "équipe",
    "clinique", "dentaire", "centre", "cabinet", "bureau", "conseil", "administration", "gouvernance",
    "direction", "membres", "personnel", "staff", "denturologiste", "hygiéniste", "hygieniste",
    "assistante", "assistant", "réceptionniste", "receptionniste", "infirmier", "infirmière",
    "technicien", "technicienne", "microsoft", "windows", "edge", "teams", "safari", "chrome",
    "firefox", "browser", "apple", "google", "android", "ios", "adobe", "linux", "ubuntu",
    "login", "signin", "signup", "subscribe", "newsletter", "feedback", "support", "help",
    "careers", "jobs", "press", "media", "news",
    # business / technical words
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
    # finance words (tickers, currencies)
    "rupiah", "rupee", "dollar", "euro", "indonesian", "currency", "currencies",
    "devises", "taux", "bourse", "action", "actions", "capital", "banque", "monnaie",
    "monetaire", "monétaire", "exchange", "trading", "crypto", "bitcoin", "ethereum",
    # organisations, countries
    "fonds", "international", "internationale", "organisation", "organization", "fmi", "imf",
    "onu", "kosovo", "pristina", "serbie", "albanie", "parlement", "gouvernement",
    "ministere", "ministère", "republique", "république",
    # department words
    "inquiries", "inquiry", "requests", "request", "demandes", "demande", "soumissions",
    "soumission", "commandes", "commande", "questions", "question", "reponse", "reponses"
}

DEPARTMENT_WORDS = (
    "inquir", "inquiry", "inquiries", "request", "demand", "demande", "order", "commande",
    "service", "support", "billing", "facturation", "sales", "vente", "ventes",
    "general", "office", "bureau", "career", "careers", "carrieres", "job", "jobs",
    "media", "press", "marketing", "admin", "info", "contact", "reception", "direction",
    "rh", "hr", "comptabilite", "accounting", "dispatch", "quote", "quotes", "soumission",
    "soumissions", "estimation", "customer", "client", "clients", "help", "aide", "urgence",
    "feedback", "alerte", "alert", "notification", "security", "securite", "webmaster"
)

COMMON_FIRST_NAMES = {
    "michel", "paul", "pierre", "jean", "alain", "marc", "luc", "eric", "denis",
    "serge", "yves", "guy", "francois", "martin", "david", "alexandre", "julien",
    "simon", "claude", "andre", "stephane", "nicolas", "patrice", "benoit", "sylvain",
    "mathieu", "sebastien", "guillaume", "christian", "gabriel", "philippe", "vincent",
    "laurent", "charles", "felix", "samuel", "alex", "louis", "maxime", "dominic",
    "etienne", "antoine", "olivier", "daniel", "robert", "richard", "bernard", "gilles",
    "jacques", "rene", "marcel", "rejean", "yvon", "normand", "gaetan", "mario",
    "bruno", "monique", "nicole", "helene", "louise", "diane", "france",
    "carole", "lucie", "suzanne", "chantal", "sylvie", "julie", "isabelle", "nathalie",
    "sophie", "marie", "catherine", "valerie", "genevieve", "stephanie", "melanie"
}


def is_institutional_name(name: str) -> bool:
    if not name:
        return False
    n = name.strip().lower()
    if bool(re.search(r"\b\d+.*(?:av\.|avenue|rue|boulevard|boul\.|ch\.|chemin|route|blvd|dr\b|drive)\b", n)):
        return False
    return bool(re.match(r"^(?:direction|administration|gouvernance|secr[ée]tariat|bureau)\b(?!\s*\(?directions?\b)", n))


def clean_person_name(raw: str) -> str:
    if is_institutional_name(raw):
        name = re.sub(r"^#+\s*", "", raw).strip()
        return re.sub(r"^\[([^\]]+)\].*$", r"\1", name).strip()
    name = re.sub(r"^#+\s*", "", raw).strip()
    name = re.sub(r"^\[([^\]]+)\].*$", r"\1", name).strip()
    name = re.sub(r"^(?:Dr\.?|Dre\.?|Me\.?|Mme\.?|Mr\.?|Ms\.?|Prof\.?)\s*", "", name, flags=re.I).strip()
    name = re.sub(
        r"\s*(?:vice|président(?:e)?|direct(?:eur|rice)|president|ceo|owner|fondat(?:eur|rice)|associé(?:e)?|gérant(?:e)?|chief|partner|director|dentiste|chirurgien(?:ne)?|docteur(?:e)?|dr|médecin|avocat(?:e)?|notaire|comptable|gestionnaire|administrat(?:eur|rice)|denturologiste|hygi[ée]niste|assistante?|r[ée]ceptionniste)$",
        "",
        name,
        flags=re.IGNORECASE,
    ).strip()
    return name


def is_valid_person_name(name: str) -> bool:
    if not name or len(name) < 3 or len(name) > 50:
        return False
    if is_institutional_name(name):
        return True
    clean = clean_person_name(name)
    parts = clean.split()
    if len(parts) < 2 or len(parts) > 4:
        return False
    if any(p.lower() in NON_NAME_WORDS for p in parts):
        return False
    for p in parts:
        if not re.match(r"^[A-ZÀ-Ý](\.|[a-zà-ÿ'\-]+)$", p):
            return False
    return True


# shop / department / brand mailboxes that look like names (webstore@, investor.relations@)
NOT_PERSON_LOCAL_WORDS = {
    "webstore", "store", "shop", "eshop", "estore", "ecomm", "ecommerce", "ecommservice", "warehouse",
    "entrepot", "legal", "juridique", "investor", "investors", "relations", "marine", "help", "aide",
    "sales", "orders", "returns", "retours", "wholesale", "distribution", "export", "import",
    "purchasing", "achats", "receiving", "plant", "usine", "print", "impression", "studio", "design",
    "web", "tech", "labo", "lab", "showroom", "outlet", "promo", "promotions", "events", "evenements",
    # hiring / press / one shop: candidatures@ is not "C. Andidatures", flagshiprome@ not "F. Lagshiprome"
    "candidature", "candidatures", "recruit", "recruiting", "recrutement", "careers", "career", "carriere",
    "carrieres", "emploi", "emplois", "jobs", "hiring", "flagship", "media", "medias", "presse", "press",
    "privacy", "newsletter", "boutique", "confidential", "confidentialite", "confidentiality",
}


def derive_executive_from_email(email: str, domain: str, site_words: Optional[Set[str]] = None,
                                page_text: Optional[str] = None) -> Optional[Dict[str, str]]:
    """Name of the person behind an address on the company domain (jdalton@ -> J. Dalton).
    page_text: the company's own pages, deaccented. When given, an initial + surname
    mailbox is read as a name only if that surname is written on those pages
    (maeva@ is not "M. Aeva", confidentialiterp@ is not "C. Onfidentialiterp")."""
    if not email or "@" not in email:
        return None
    local, em_domain = email.split("@", 1)
    if em_domain.lower() != domain.lower():
        return None
    local = local.lower().strip()
    if any(email.lower().startswith(p) for p in GENERIC_PREFIXES):
        return None
    if any(b in local for b in ("test", "user", "dummy", "sample", "name", "email", "placeholder", "admin", "info")):
        return None
    if any(w in local for w in DEPARTMENT_WORDS):
        return None
    if WORKER_EXTRAS and (is_role_mailbox_local(local) or mailbox_is_not_a_person(local, domain)):
        return None
    if WORKER_EXTRAS:
        bare = re.sub(r"[^a-z]", "", local)
        tokens = [t for t in re.split(r"[._\-+]", local) if t]
        if any(t in NOT_PERSON_LOCAL_WORDS for t in tokens) or any(
                w in bare for w in NOT_PERSON_LOCAL_WORDS if len(w) >= 6):
            return None
        if site_words and len(bare) >= 5 and bare in site_words:
            return None  # harlequin@ when the site has /harlequin/ pages: a product line, not a person

    # just a first name: michel@anipak.ca
    if local in COMMON_FIRST_NAMES:
        return {"name": local.capitalize(), "title": "Direction / Contact Exécutif", "email": email}

    # first.last / first_last / first-last
    m_split = re.match(r"^([a-z]{2,})[._\-]([a-z]{2,})$", local)
    if m_split:
        f_raw, l_raw = m_split.group(1), m_split.group(2)
        if (f_raw not in NON_NAME_WORDS and l_raw not in NON_NAME_WORDS and
            not any(w in f_raw for w in DEPARTMENT_WORDS) and
            not any(w in l_raw for w in DEPARTMENT_WORDS)):
            full_name = f"{f_raw.capitalize()} {l_raw.capitalize()}"
            if WORKER_EXTRAS and len(f_raw) <= 2 and f_raw not in COMMON_FIRST_NAMES:
                full_name = f"{f_raw[0].upper()}. {l_raw.capitalize()}"  # ju.provencher -> J. Provencher
            return {"name": full_name, "title": "Direction / Contact Exécutif", "email": email}

    # initial + last name: nriendeau
    m_init = re.match(r"^([a-z])([a-z]{3,})$", local)
    if m_init:
        init, surname = m_init.group(1).upper(), m_init.group(2).lower()
        if WORKER_EXTRAS and not plausible_surname(surname):
            return None
        if WORKER_EXTRAS and page_text is not None and not word_in(surname, page_text):
            return None
        if (surname not in NON_NAME_WORDS and
            not any(w in surname for w in DEPARTMENT_WORDS) and
            not any(surname.startswith(g.replace("@", "")) for g in GENERIC_PREFIXES)):
            full_name = f"{init}. {surname.capitalize()}"
            return {"name": full_name, "title": "Direction", "email": email}

    return None


def extract_people_from_dom(html: str) -> List[Dict[str, Any]]:
    if not html:
        return []
    try:
        soup = BeautifulSoup(html, "html.parser")
        results = []
        seen = set()

        # staff / team cards
        selectors = [
            "[data-ux='ContentCard']", "[data-ux='Card']",
            ".people__item", ".team__item", ".team-member", ".team-card", ".person-card",
            ".profile-card", "[class*='people__item']", "[class*='team-member']",
            "[class*='person__card']", "[class*='member-card']", "[class*='staff-member']",
            "[class*='staff-card']", "[class*='doctor-card']", "[class*='dentist-card']",
            "[class*='leadership-card']", "[class*='bio-card']", "[class*='board-member']"
        ]
        card_nodes = soup.select(", ".join(selectors))
        for card in card_nodes:
            heading = card.find(["h1", "h2", "h3", "h4", "h5", "h6", "strong"])
            cand_raw = heading.get_text(strip=True) if heading else ""
            if not cand_raw:
                lines = [l.strip() for l in card.get_text("\n", strip=True).split("\n") if l.strip()]
                cand_raw = lines[0] if lines else ""

            cand_name = clean_person_name(cand_raw)
            if not is_valid_person_name(cand_name):
                continue
            norm = cand_name.lower()
            if norm in seen:
                continue

            card_text = card.get_text(" ", strip=True)
            m_t = EXEC_TITLE_RE.search(card_text)
            title = m_t.group(0).strip() if m_t else "Executive"

            email = None
            mail_a = card.select_one('a[href^="mailto:"]')
            if mail_a:
                raw_href = mail_a.get("href", "")
                cleaned = raw_href.replace("mailto:", "").split("?")[0].strip().lower()
                if "@" in cleaned and "." in cleaned:
                    email = cleaned

            phone = None
            tel_a = card.select_one('a[href^="tel:"]')
            if tel_a:
                phone_raw = tel_a.get("href", "").replace("tel:", "").strip()
                vp = extract_valid_phones(phone_raw)
                phone = vp[0] if vp else None

            seen.add(norm)
            results.append({
                "name": cand_name,
                "title": title,
                "email": email,
                "phone": phone
            })

        # profile links: /staff/dr-anthony-mikhayel
        staff_links = soup.find_all("a", href=re.compile(r"/(?:staff|equipe|team|dr-|people|leadership)/", re.I))
        for a in staff_links:
            link_text = a.get_text(" ", strip=True)
            clean_l = clean_person_name(link_text)
            if not is_valid_person_name(clean_l):
                continue
            norm = clean_l.lower()
            if norm in seen:
                continue

            link_no_prefix = re.sub(r"^(?:Dr\.?|Mme\.?|Mr\.?|Ms\.?|Prof\.?)\s*", "", link_text, flags=re.I)
            m_t = EXEC_TITLE_RE.search(link_no_prefix) or EXEC_TITLE_RE.search(link_text)
            title = m_t.group(0).strip() if m_t else ("Dr" if link_text.lower().startswith("dr") else "Executive")
            seen.add(norm)
            results.append({
                "name": clean_l,
                "title": title,
                "email": None,
                "phone": None
            })

        # mailto links: look for a name next to them
        for mail_a in soup.select('a[href^="mailto:"]'):
            raw_href = mail_a.get("href", "")
            cleaned_email = raw_href.replace("mailto:", "").split("?")[0].strip().lower()
            if "@" not in cleaned_email or "." not in cleaned_email:
                continue

            curr = mail_a.parent
            for _ in range(3):
                if not curr:
                    break
                heading = curr.find(["h1", "h2", "h3", "h4", "h5", "h6", "strong"])
                if heading:
                    h_clean = clean_person_name(heading.get_text(strip=True))
                    if is_valid_person_name(h_clean):
                        h_norm = h_clean.lower()
                        existing = next((r for r in results if r["name"].lower() == h_norm), None)
                        if existing and not existing.get("email"):
                            existing["email"] = cleaned_email
                        elif not existing and h_norm not in seen and len(results) < 30:
                            m_t = EXEC_TITLE_RE.search(curr.get_text(" ", strip=True))
                            seen.add(h_norm)
                            results.append({
                                "name": h_clean,
                                "title": m_t.group(0).strip() if m_t else "Executive",
                                "email": cleaned_email,
                                "phone": None
                            })
                        break
                curr = curr.parent

        return results
    except Exception:
        return []


def extract_people_from_markdown(text: str) -> List[Dict[str, str]]:
    if not text:
        return []
    results = []
    seen = set()
    name_pat = r"([A-ZÀ-Ý][a-zà-ÿ'\-]+(?:[ \t]+[A-ZÀ-Ý][a-zà-ÿ'\-]+){1,2})"
    title_words = (
        r"(?:Président(?:e)?(?:[- ]Directeur[- ]Général)?|Vice[- ]Président(?:e)?|"
        r"Direct(?:eur|rice)(?:\s+Général(?:e)?|\s+d'[ée]tudes|\s+des\s+[ée]tudes)?|"
        r"Propriétaire|Fondat(?:eur|rice)|Associé(?:e)?|Gérant(?:e)?|Administrat(?:eur|rice)|"
        r"Recteur|Rectrice|Doyen(?:ne)?|Principal(?:e)?|Provost|Chancellor|Coordonnat(?:eur|rice)|"
        r"Secrétaire(?:\s+Général(?:e)?|[- /]Tr?[ée]sori[èe]re|[- /]Tr?[ée]sorier)?|Tr?[ée]sorier(?:i[èe]re)?|DG|PDG|"
        r"Chief Executive Officer|CEO|CFO|COO|CTO|CMO|CRO|President|Owner|Founder|"
        r"General Manager|Managing Director|Partner|Executive Director|Director|VP|Vice[- ]President|"
        r"Dentiste|Chirurgien(?:ne)?(?:\s+Dentiste)?|Docteur(?:e)?|Dr|Médecin|Avocat(?:e)?|Notaire|Comptable|Gestionnaire)"
    )

    # "Name, Title" or "Title: Name" on one line
    pats = [
        re.compile(rf"{name_pat}[ \t]*[,–—\-][ \t]*((?i:{title_words}))"),
        re.compile(rf"((?i:{title_words}))[ \t]*[:,–—\-][ \t]*{name_pat}"),
    ]
    for idx, pat in enumerate(pats):
        for m in pat.finditer(text):
            raw_name = m.group(1 if idx == 0 else 2).strip()
            raw_title = m.group(2 if idx == 0 else 1).strip()
            clean_name = clean_person_name(raw_name)
            if not is_valid_person_name(clean_name):
                continue
            clean_norm = clean_name.lower()
            if clean_norm not in seen and len(results) < 30:
                seen.add(clean_norm)
                results.append({"name": clean_name, "title": raw_title})

    # sentences: "Fondé par Christian Rock"
    title_single = (
        r"(?:Président(?:e)?|Vice[- ]Président(?:e)?|Direct(?:eur|rice)|Propriétaire|Fondat(?:eur|rice)|"
        r"Associé(?:e)?|Gérant(?:e)?|Administrat(?:eur|rice)|DG|PDG|Chief Executive Officer|CEO|CFO|COO|"
        r"CTO|CMO|CRO|President|Owner|Founder|General Manager|Managing Director|Partner|Executive Director|"
        r"Director|VP|Vice[- ]President|Dentiste|Chirurgien(?:ne)?|Docteur(?:e)?|Dre?|Médecin|Avocat(?:e)?|Notaire)"
    )
    pat_narrative_en = re.compile(
        rf"\b({title_single}(?:\s*(?i:and|&|et)\s*{title_single})?)\s+([A-ZÀ-Ý][a-zà-ÿ'\-]+(?:\s+[A-ZÀ-Ý][a-zà-ÿ'\-]+){{1,2}})\b"
    )
    pat_narrative_fr = re.compile(
        rf"\b(?i:fondé|fondée|créé|créée|dirigé|dirigée)\s+(?i:par)\s+(?:(?i:l[ea]|notre)\s+)?({title_single}\s+)?([A-ZÀ-Ý][a-zà-ÿ'\-]+(?:\s+[A-ZÀ-Ý][a-zà-ÿ'\-]+){{1,2}})\b"
    )
    for m in pat_narrative_en.finditer(text):
        raw_t = (m.group(1) or "").strip()
        raw_n = (m.group(2) or "").strip()
        clean_n = clean_person_name(raw_n)
        if is_valid_person_name(clean_n):
            norm = clean_n.lower()
            if norm not in seen and len(results) < 30:
                seen.add(norm)
                results.append({"name": clean_n, "title": raw_t or "Executive"})

    for m in pat_narrative_fr.finditer(text):
        raw_t = (m.group(1) or "").strip()
        raw_n = (m.group(2) or "").strip()
        clean_n = clean_person_name(raw_n)
        if is_valid_person_name(clean_n):
            norm = clean_n.lower()
            if norm not in seen and len(results) < 30:
                seen.add(norm)
                results.append({"name": clean_n, "title": raw_t or "Fondateur / Dirigeant"})

    # name and title on nearby lines
    lines = [l.strip() for l in text.split("\n") if l.strip()]
    title_sub_re = re.compile(rf"\b({title_words})\b", re.I)

    for i, line in enumerate(lines):
        raw_name = re.sub(r"^#+\s*", "", line).strip()
        raw_name = re.sub(r"^\[([^\]]+)\].*$", r"\1", raw_name).strip()
        clean_name = clean_person_name(raw_name)

        # name first
        if is_valid_person_name(clean_name):
            clean_norm = clean_name.lower()
            if clean_norm not in seen:
                matched_title = None
                matched_email = None
                for offset in range(1, 6):
                    if i + offset >= len(lines):
                        break
                    cand_line = lines[i + offset]
                    if len(cand_line) <= 80:
                        m_t = title_sub_re.search(cand_line)
                        if m_t and not matched_title:
                            matched_title = m_t.group(0).strip()
                    m_e = re.search(r"(?:mailto:)?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})", cand_line)
                    if m_e and not matched_email:
                        matched_email = m_e.group(1).lower()
                    cand_clean = clean_person_name(re.sub(r"^#+\s*", "", cand_line).strip())
                    if is_valid_person_name(cand_clean) and cand_clean.lower() != clean_norm:
                        break

                if not matched_title and len(line) <= 80:
                    m_same = title_sub_re.search(line)
                    if m_same:
                        matched_title = m_same.group(0).strip()

                if matched_title and len(results) < 30:
                    seen.add(clean_norm)
                    item = {"name": clean_name, "title": matched_title}
                    if matched_email:
                        item["email"] = matched_email
                    results.append(item)

        # title first
        title_only_match = re.match(rf"^\s*({title_words})\s*$", line, re.I)
        if title_only_match:
            found_title = title_only_match.group(1).strip()
            for offset in range(1, 5):
                if i + offset >= len(lines):
                    break
                next_line = lines[i + offset]
                cand_raw = re.sub(r"^#+\s*", "", next_line).strip()
                cand_raw = re.sub(r"^\[([^\]]+)\].*$", r"\1", cand_raw).strip()
                cand_clean = clean_person_name(cand_raw)
                if is_valid_person_name(cand_clean):
                    clean_norm = cand_clean.lower()
                    if clean_norm not in seen and len(results) < 30:
                        seen.add(clean_norm)
                        matched_email = None
                        for sub_offset in range(1, 4):
                            if i + offset + sub_offset >= len(lines):
                                break
                            sub_line = lines[i + offset + sub_offset]
                            m_e = re.search(r"(?:mailto:)?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})", sub_line)
                            if m_e:
                                matched_email = m_e.group(1).lower()
                                break
                        item = {"name": cand_clean, "title": found_title}
                        if matched_email:
                            item["email"] = matched_email
                        results.append(item)
                    break

    return results


def mx_ok(domain: str) -> bool:
    try:
        import dns.resolver
        return len(dns.resolver.resolve(domain, "MX", lifetime=4)) > 0
    except Exception:
        try:
            socket.gethostbyname(domain)
            return True
        except Exception:
            return False


# --- DNS: who hosts the mail
async def spiderfoot_recon_domain(domain: str) -> Dict[str, Any]:
    """MX / SPF / TXT records -> mail provider."""
    recon = {"mx_records": [], "spf": None, "mail_provider": "Unknown"}
    try:
        import dns.resolver
        with suppress(Exception):
            mx_answers = dns.resolver.resolve(domain, "MX", lifetime=3)
            recon["mx_records"] = [str(r.exchange).strip(".") for r in mx_answers]
            mx_joined = " ".join(recon["mx_records"]).lower()
            if "google" in mx_joined or "aspmx" in mx_joined:
                recon["mail_provider"] = "Google Workspace"
            elif "outlook" in mx_joined or "protection.outlook" in mx_joined:
                recon["mail_provider"] = "Microsoft 365"
            elif "zoho" in mx_joined:
                recon["mail_provider"] = "Zoho Mail"
            elif "ovh" in mx_joined:
                recon["mail_provider"] = "OVHcloud"
        with suppress(Exception):
            txt_answers = dns.resolver.resolve(domain, "TXT", lifetime=3)
            for r in txt_answers:
                txt_data = b"".join(r.strings).decode("utf-8", errors="ignore")
                if "v=spf1" in txt_data:
                    recon["spf"] = txt_data
                    break
    except Exception:
        pass
    return recon


# --- Certificate logs (crt.sh) and search results for the domain
async def harvester_passive_discovery(domain: str, company_name: str) -> Tuple[List[str], List[str]]:
    """Emails and subdomains seen in crt.sh and search results."""
    discovered_emails: List[str] = []
    discovered_subdomains: List[str] = []

    dork_query = f'site:{domain} "@{domain}"'
    dork_urls = await search(dork_query, lambda h: not any(b in h for b in BAD_HOSTS))
    for url in dork_urls[:3]:
        r = await fetch_text(url, allow_browser=False)
        for em in EMAIL_RE.findall(r["html"]):
            em_clean = em.lower().strip()
            if em_clean.endswith("@" + domain.lower()) or em_clean.endswith("." + domain.lower()):
                discovered_emails.append(em_clean)

    try:
        async with httpx.AsyncClient(timeout=6) as client:
            resp = await client.get(f"https://crt.sh/?q=%25.{domain}&output=json")
            if resp.status_code == 200:
                data = resp.json()
                for entry in data[:15]:
                    name_value = entry.get("name_value", "")
                    for sub in name_value.split("\n"):
                        sub = sub.strip().lower()
                        if sub.endswith(domain) and sub != domain and "*" not in sub:
                            if sub not in discovered_subdomains:
                                discovered_subdomains.append(sub)
    except Exception:
        pass

    return clean_emails(discovered_emails), discovered_subdomains[:8]


# --- Name -> address guesses (off when the web app asks for found emails only)
def generate_candidate_permutations(exec_name: str, domain: str) -> List[str]:
    """first.last@, flast@ ... for a name."""
    if not exec_name or not domain:
        return []
    clean = deaccent(exec_name)
    parts = [re.sub(r"[^a-z]", "", p) for p in clean.split() if len(p) >= 2]
    if len(parts) < 2:
        return [f"{parts[0]}@{domain}"] if parts else []

    first, last = parts[0], parts[-1]
    return [
        f"{first}.{last}@{domain}",
        f"{first[0]}.{last}@{domain}",
        f"{first[0]}{last}@{domain}",
        f"{first}@{domain}",
        f"{last}@{domain}",
        f"{first}{last}@{domain}",
        f"{first}_{last}@{domain}",
    ]


def decode_bing_u(u_val: str) -> Optional[str]:
    """Bing u=a1<base64> -> real URL."""
    if u_val.startswith("a1"):
        b64 = u_val[2:] + "=" * ((4 - len(u_val[2:]) % 4) % 4)
        try:
            return base64.urlsafe_b64decode(b64).decode("utf-8", errors="ignore")
        except Exception:
            return None
    return None


def _extract_search_links(html: str, link_filter=None) -> List[str]:
    """Result links from a search page."""
    if not html:
        return []
    soup = BeautifulSoup(html, "html.parser")
    links: List[str] = []
    for a in soup.select("a[href]"):
        href = a["href"].strip()

        # 1. DuckDuckGo redirect
        if "duckduckgo.com/l/?uddg=" in href or "/l/?uddg=" in href:
            full = "https:" + href if href.startswith("//") else href
            uddg = parse_qs(urlparse(full).query).get("uddg", [""])[0]
            if uddg:
                href = unquote(uddg)

        # 2. Bing redirect /ck/a carrying u=a1<base64>
        elif "bing.com/ck/a" in href:
            qs = parse_qs(urlparse(href).query)
            u = qs.get("u", [""])[0]
            if u:
                dec = decode_bing_u(u)
                if dec:
                    href = dec

        # 3. Yahoo redirect
        elif "/r.search.yahoo.com/" in href or "/RU=" in href:
            m = re.search(r"/RU=([^/]+)/", href)
            if m:
                href = unquote(m.group(1))

        # 4. Google redirect
        elif "google." in href and "/url?" in href:
            qs = parse_qs(urlparse(href).query)
            g_url = qs.get("url", [""])[0] or qs.get("q", [""])[0]
            if g_url:
                href = unquote(g_url)

        if not href.startswith("http"):
            continue

        host = urlparse(href).netloc.lower().replace("www.", "")
        if not host or "." not in host:
            continue
        if any(b in host for b in BAD_HOSTS):
            continue
        if host in ("bing.com", "microsoft.com", "yahoo.com", "duckduckgo.com", "google.com"):
            continue
        if link_filter and not link_filter(href):
            continue
        if href not in links:
            links.append(href)
    return links[:25]


async def search(query_or_url: str, link_filter=None, allow_browser: bool = True) -> List[str]:
    """Try the search engines in turn until one gives enough links."""
    parsed = urlparse(query_or_url)
    qs = parse_qs(parsed.query)
    q = qs.get("q", [""])[0] or qs.get("p", [""])[0]
    if not q and not query_or_url.startswith("http"):
        q = query_or_url

    clean_q = q or query_or_url
    results: List[str] = []
    serper_answered = False  # Google (Serper) already gave links: the free engines are not needed

    # own SearXNG if SEARXNG_URL is set
    if WORKER_EXTRAS and SEARXNG_URL and _engine_allowed("searxng"):
        try:
            async with httpx.AsyncClient(timeout=_search_timeout(), headers={"User-Agent": UA}) as client:
                r = await client.get(f"{SEARXNG_URL}/search",
                                     params={"q": clean_q, "format": "json", "language": "fr-CA"})
                found_before = len(results)
                if r.status_code == 200:
                    for it in (r.json().get("results") or [])[:25]:
                        u = it.get("url") or ""
                        host = urlparse(u).netloc.lower().replace("www.", "")
                        if (u.startswith("http") and host and not any(b in host for b in BAD_HOSTS)
                                and (not link_filter or link_filter(u)) and u not in results):
                            results.append(u)
                _engine_answered("searxng", r.status_code, len(results) - found_before, r.text)
        except Exception as e:
            _engine_failed("searxng", e)

    # Brave API (BRAVE_API_KEY)
    if BRAVE_API_KEY:
        try:
            br = await search_api_request(
                "GET", "https://api.search.brave.com/res/v1/web/search",
                params={"q": clean_q, "count": 10, "country": "ca", "search_lang": "fr"},
                headers={"Accept": "application/json", "X-Subscription-Token": BRAVE_API_KEY},
            )
            found_before = len(results)
            if br.status_code == 200:
                items = (br.json().get("web") or {}).get("results") or []
                for it in items:
                    u = it.get("url")
                    if u and u.startswith("http"):
                        host = urlparse(u).netloc.lower().replace("www.", "")
                        if not any(b in host for b in BAD_HOSTS) and (not link_filter or link_filter(u)) and u not in results:
                            results.append(u)
            _engine_answered("brave-api", br.status_code, len(results) - found_before)
        except Exception as e:
            _engine_failed("brave-api", e)

    # Apify: Google results through Apify (APIFY_SEARCH = serp or actor)
    if WORKER_EXTRAS and APIFY_SEARCH in ("serp", "actor") and len(results) < 5 and _engine_allowed("apify"):
        try:
            a_status, a_links, a_text = await apify_search(clean_q)
            if a_status:
                found_before = len(results)
                for u in a_links:
                    host = urlparse(u).netloc.lower().replace("www.", "")
                    if (host and not any(b in host for b in BAD_HOSTS)
                            and (not link_filter or link_filter(u)) and u not in results):
                        results.append(u)
                got = len(results) - found_before
                _engine_answered("apify", 200 if a_status in (200, 201) else a_status, got,
                                 a_text if a_status == 200 and not a_links else "")
                if a_status in (200, 201):
                    print(f"   [SEARCH] apify ({APIFY_SEARCH}): {clean_q[:90]!r} -> {got} link(s)"
                          + (f" ({len(a_links) - got} dropped: directories / filtered)" if len(a_links) > got else ""),
                          flush=True)
                    serper_answered = True  # Google answered: the free engines are not needed
                else:
                    print(f"   [SEARCH] apify ({APIFY_SEARCH}): {clean_q[:90]!r} -> refused: "
                          f"{apify_refusal(a_status, a_text)}", flush=True)
        except Exception as e:
            _engine_failed("apify", e)
            print(f"   [SEARCH] apify ({APIFY_SEARCH}): {clean_q[:90]!r} -> failed: {error_reason(e)}", flush=True)

    # Serper.dev, Google results (SERPER_API_KEY, and the batch's Serper box ticked)
    if WORKER_EXTRAS and SERPER_API_KEY and _serper_on.get() and len(results) < 5:
        try:
            sr = await search_api_request(
                "POST", "https://google.serper.dev/search", timeout=12,
                json={"q": clean_q, "gl": "ca", "hl": "fr", "num": 10},
                headers={"X-API-KEY": SERPER_API_KEY, "Content-Type": "application/json"},
            )
            found_before = len(results)
            organic = []
            if sr.status_code == 200:
                organic = sr.json().get("organic") or []
                for it in organic:
                    u = it.get("link") or ""
                    host = urlparse(u).netloc.lower().replace("www.", "")
                    if (u.startswith("http") and host and not any(b in host for b in BAD_HOSTS)
                            and (not link_filter or link_filter(u)) and u not in results):
                        results.append(u)
            _engine_answered("serper", sr.status_code, len(results) - found_before)
            got = len(results) - found_before
            if sr.status_code == 200:
                print(f"   [SEARCH] serper (google): {clean_q[:90]!r} -> {got} link(s)"
                      + (f" ({len(organic) - got} dropped: directories / filtered)" if len(organic) > got else ""),
                      flush=True)
            else:
                print(f"   [SEARCH] serper (google): {clean_q[:90]!r} -> refused: {serper_refusal(sr)}", flush=True)
            if got or (WORKER_EXTRAS and sr.status_code == 200):
                # Serper works: an empty answer means Google has nothing either, and the free
                # engines are not asked. They are used only when Serper is missing, refused or down.
                serper_answered = True
        except Exception as e:
            _engine_failed("serper", e)
            print(f"   [SEARCH] serper (google): {clean_q[:90]!r} -> failed: {error_reason(e)}", flush=True)

    # Google CSE (GOOGLE_CSE_KEY + GOOGLE_CSE_CX)
    if GOOGLE_CSE_KEY and GOOGLE_CSE_CX and len(results) < 5:
        try:
            async with httpx.AsyncClient(timeout=3.5) as client:
                gr = await client.get(
                    "https://www.googleapis.com/customsearch/v1",
                    params={"key": GOOGLE_CSE_KEY, "cx": GOOGLE_CSE_CX, "q": clean_q, "num": 10},
                )
                if gr.status_code == 200:
                    for it in gr.json().get("items", []):
                        u = it.get("link")
                        if u and u.startswith("http"):
                            host = urlparse(u).netloc.lower().replace("www.", "")
                            if not any(b in host for b in BAD_HOSTS) and (not link_filter or link_filter(u)) and u not in results:
                                results.append(u)
        except Exception:
            pass

    # DuckDuckGo html
    if len(results) < 5 and not serper_answered and _engine_allowed("duckduckgo"):
        ddg_url = f"https://html.duckduckgo.com/html/?q={quote_plus(clean_q)}"
        try:
            async with httpx.AsyncClient(
                timeout=_search_timeout(), follow_redirects=True, **proxy_kw("search"),
                headers={"User-Agent": UA_SEARCH, "Accept-Language": "fr-CA,fr;q=0.9,en-CA;q=0.8"}
            ) as client:
                r = await client.get(ddg_url)
                found_before = len(results)
                if r.status_code == 200:
                    for l in _extract_search_links(r.text, link_filter):
                        if l not in results:
                            results.append(l)
                _engine_answered("duckduckgo", r.status_code, len(results) - found_before, r.text)
        except Exception as e:
            _engine_failed("duckduckgo", e)

    # Bing
    if len(results) < 5 and not serper_answered and _engine_allowed("bing"):
        bing_url = f"https://www.bing.com/search?q={quote_plus(clean_q)}&cc=CA&setlang=fr"
        try:
            async with httpx.AsyncClient(
                timeout=_search_timeout(), follow_redirects=True, **proxy_kw("search"),
                headers={"User-Agent": UA, "Accept-Language": "fr-CA,fr;q=0.9,en-CA;q=0.8"}
            ) as client:
                r = await client.get(bing_url)
                found_before = len(results)
                if r.status_code == 200:
                    for l in _extract_search_links(r.text, link_filter):
                        if l not in results:
                            results.append(l)
                _engine_answered("bing", r.status_code, len(results) - found_before, r.text)
        except Exception as e:
            _engine_failed("bing", e)

    # Yahoo
    if len(results) < 5 and not serper_answered and _engine_allowed("yahoo"):
        yahoo_url = f"https://ca.search.yahoo.com/search?p={quote_plus(clean_q)}"
        try:
            async with httpx.AsyncClient(
                timeout=_search_timeout(), follow_redirects=True, **proxy_kw("search"),
                headers={"User-Agent": UA, "Accept-Language": "fr-CA,fr;q=0.9,en-CA;q=0.8"}
            ) as client:
                r = await client.get(yahoo_url)
                found_before = len(results)
                if r.status_code == 200:
                    for l in _extract_search_links(r.text, link_filter):
                        if l not in results:
                            results.append(l)
                _engine_answered("yahoo", r.status_code, len(results) - found_before, r.text)
        except Exception as e:
            _engine_failed("yahoo", e)

    # Mojeek, Brave (no key) if still short
    if WORKER_EXTRAS:
        for engine, engine_url, own_host in (
            ("mojeek", f"https://www.mojeek.com/search?q={quote_plus(clean_q)}", "mojeek."),
            ("brave", f"https://search.brave.com/search?q={quote_plus(clean_q)}&source=web", "brave.com"),
        ):
            if len(results) >= 5 or serper_answered or not _engine_allowed(engine):
                continue

            def _engine_filter(href, _own=own_host, _f=link_filter):
                h = urlparse(href).netloc.lower()
                if _own in h or any(x in h for x in SEARCH_ENGINE_NOISE_HOSTS):
                    return False
                return not _f or _f(href)

            try:
                async with httpx.AsyncClient(
                    timeout=_search_timeout(), follow_redirects=True, **proxy_kw("search"),
                    headers={"User-Agent": UA, "Accept-Language": "fr-CA,fr;q=0.9,en-CA;q=0.8"}
                ) as client:
                    r = await client.get(engine_url)
                    found_before = len(results)
                    if r.status_code == 200:
                        for l in _extract_search_links(r.text, _engine_filter):
                            if l not in results:
                                results.append(l)
                    _engine_answered(engine, r.status_code, len(results) - found_before, r.text)
            except Exception as e:
                _engine_failed(engine, e)

    return results[:25]


def activity_matches(page_text: str, activity: Optional[str]) -> bool:
    """False when the page clearly talks about another line of business."""
    if not activity or len(activity) < 4:
        return True
    stopwords = {"services", "fourniture", "commerce", "autre", "autres", "vente", "activite", "activités", "generale", "générale", "d'autres", "detail", "détail"}
    act_tokens = [
        deaccent(t) for t in re.split(r"[^a-zA-ZÀ-ÿ]+", activity.lower())
        if len(t) >= 4 and deaccent(t) not in stopwords
    ]
    if not act_tokens:
        return True
    flat_text = deaccent(page_text.lower())
    return any(tok in flat_text for tok in act_tokens)


def company_tokens(name: str) -> List[str]:
    base = LEGAL_SUFFIX_RE.sub(" ", deaccent(name.lower()))
    generic = {"quebec", "canada", "services", "groupe", "gestion", "solutions", "holding", "holdings", "entreprise", "entreprises", "cie", "ltee"}
    return [t for t in re.split(r"[^a-z0-9]+", base) if len(t) >= 4 and t not in generic]


def mentions_company(text: str, tokens: List[str], neq: Optional[str], domain: Optional[str]) -> bool:
    t = deaccent(text)
    if neq and neq.lower() in t:
        return True
    if domain and domain.lower() in t:
        return True
    if not tokens:
        return False
    return sum(1 for tok in tokens if tok in t) >= min(2, len(tokens))


def canada_match(text: str, url: str = "") -> bool:
    host = urlparse(url).netloc.lower()
    return host.endswith(".ca") or bool(CANADA_RE.search(text))


def trusted_company_page(text: str, url: str, company: str, neq: Optional[str], domain: Optional[str] = None) -> bool:
    if not text or not mentions_company(text, company_tokens(company), neq, domain):
        return False
    if not canada_match(text, url):
        return False
    return not FOREIGN_LOCATION_RE.search(text) or bool(CANADA_RE.search(text))


async def reverse_check(value: str, kind: str, company: str, neq: Optional[str], domain: Optional[str]) -> Dict[str, Any]:
    tokens = company_tokens(company)
    digits = re.sub(r"\D", "", value)
    confirmations, unrelated, sources, notes = 0, 0, [], []

    queries = [f'"{value}"']
    if kind == "phone" and len(digits) >= 10:
        d = digits[-10:]
        queries.append(f'"{d[:3]}-{d[3:6]}-{d[6:]}"')

    links: List[str] = []
    for q in queries:
        try:
            hits = await search(q, lambda h: not any(b in h for b in BAD_HOSTS))
            for h in hits:
                if h not in links:
                    links.append(h)
        except Exception as e:
            notes.append(f"search failed: {e}")

    for url in links[:3]:
        try:
            r = await fetch_text(url, wait_ms=300, allow_browser=False)
            text = clean_html_to_markdown(r["html"])
        except Exception:
            continue
        has_value = value.lower() in text.lower() or (
            kind == "phone" and len(digits) >= 10 and digits[-10:] in re.sub(r"\D", "", text)
        )
        if not has_value:
            continue
        host = urlparse(url).netloc.replace("www.", "").lower()
        company_match = mentions_company(text, tokens, neq, domain) or (domain and host == domain)
        if company_match and canada_match(text, url):
            confirmations += 1
            sources.append(host)
            notes.append(f"{host} publishes it together with the company")
        elif company_match:
            notes.append(f"{host} names the company but has no Canadian location evidence")
        else:
            unrelated += 1
            notes.append(f"{host} publishes it but never names the company")

    return {
        "value": value,
        "kind": kind,
        "confirmations": confirmations,
        "unrelated": unrelated,
        "matched": confirmations > 0,
        "conflicting": confirmations == 0 and unrelated >= 2,
        "sources": sources,
        "notes": notes,
    }


# ---------------------------------------------------------------- /verify Endpoint
class VerifyIn(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    value: str
    kind: str = "email"
    company: str = Field("", alias="company_name")
    neq: Optional[str] = None
    domain: Optional[str] = None


@app.post("/verify")
async def verify(body: VerifyIn, x_worker_secret: Optional[str] = Header(None)):
    verify_auth(x_worker_secret)
    print(f"[VERIFY] Checking {body.kind}: '{body.value}' for '{body.company}'", flush=True)
    result = await reverse_check(body.value, body.kind, body.company, body.neq, body.domain)
    if body.kind == "email" and "@" in body.value:
        result["mx"] = mx_ok(body.value.split("@")[-1])
    print(f"   [VERIFY] Result: matched={result.get('matched')} (confirmations={result.get('confirmations')})", flush=True)
    return {"ok": True, **result}


# ---------------------------------------------------------------- Extras
# WORKER_EXTRAS=0 turns everything below off and the worker behaves like the
# first version.
WORKER_EXTRAS = os.environ.get("WORKER_EXTRAS", "1") != "0"
if WORKER_EXTRAS:
    # Do not start an address in the middle of a word: "Expédition@x.ca" is not "dition@x.ca".
    EMAIL_RE = re.compile(r"(?<![\w.%+\-])[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")

    # Pages that carry their text inside scripts keep it escaped: "\ninfo@ykk.ca" was read
    # as "ninfo@ykk.ca" and "<sales@x.com" as "u003csales@x.com". The escapes are
    # turned back into plain characters before addresses are read.
    _ESCAPED_TEXT_RE = re.compile(r"\\[nrt]|\\?u00(?:3[ce]|22|27)|\\x3[ce]", re.IGNORECASE)

    class _UnescapedEmailRe:
        def __init__(self, rx: "re.Pattern[str]"):
            self.rx = rx
            self.pattern = rx.pattern

        @staticmethod
        def _plain(text: Any) -> Any:
            if not isinstance(text, str) or "\\" not in text and "u00" not in text.lower():
                return text
            return _ESCAPED_TEXT_RE.sub(" ", re.sub(r"\\u0040", "@", text, flags=re.IGNORECASE))

        def findall(self, text: Any, *a: Any) -> List[Any]:
            return self.rx.findall(self._plain(text), *a)

        def finditer(self, text: Any, *a: Any):
            return self.rx.finditer(self._plain(text), *a)

        def search(self, text: Any, *a: Any):
            return self.rx.search(self._plain(text), *a)

        def __getattr__(self, name: str) -> Any:
            return getattr(self.rx, name)

    EMAIL_RE = _UnescapedEmailRe(EMAIL_RE)  # type: ignore[assignment]
SEARXNG_URL = os.environ.get("SEARXNG_URL", "").strip().rstrip("/")

# --- optional paid search API and optional proxy. All empty = searching and
# fetching work exactly as before.
SERPER_API_KEY = os.environ.get("SERPER_API_KEY", "").strip()   # serper.dev, Google results
APIFY_PROXY_PASSWORD = os.environ.get("APIFY_PROXY_PASSWORD", "").strip()  # Apify Console -> Proxy
APIFY_PROXY_GROUPS = os.environ.get("APIFY_PROXY_GROUPS", "").strip()      # e.g. RESIDENTIAL (empty = datacenter)
APIFY_PROXY_COUNTRY = os.environ.get("APIFY_PROXY_COUNTRY", "CA").strip()
PROXY_URL = os.environ.get("PROXY_URL", "").strip()  # any other provider: http://user:pass@host:port

# --- Apify runner (runner-apify): Apify searches Google and its proxy changes IP per company.
# APIFY_TOKEN       Apify Console -> Settings -> API & Integrations (the proxy password is read from it)
# APIFY_SEARCH      serp  = Google through Apify's Google SERP proxy (fast, paid per search page)
#                   actor = an Apify Store actor (APIFY_SEARCH_ACTOR), slower: each call starts the actor
#                   off   = no Apify search
# APIFY_MAX_SEARCHES  stop using Apify search after this many searches (per worker copy), to cap spending
# APIFY_ROTATE      1 = new proxy IP for every company, and a second one when a site blocks the first
# APIFY_KEEP_SERPER 1 = Serper stays on as well (off by default, so the comparison is Apify alone)
APIFY_TOKEN = os.environ.get("APIFY_TOKEN", "").strip()


def _apify_proxy_password_from_token() -> str:
    if not APIFY_TOKEN:
        return ""
    try:
        r = httpx.get("https://api.apify.com/v2/users/me", params={"token": APIFY_TOKEN}, timeout=10)
        if r.status_code == 200:
            return str((((r.json() or {}).get("data") or {}).get("proxy") or {}).get("password") or "")
        print(f"   [APIFY] token refused (HTTP {r.status_code}) - check APIFY_TOKEN", flush=True)
    except Exception as e:
        print(f"   [APIFY] could not reach api.apify.com: {e}", flush=True)
    return ""


if not APIFY_PROXY_PASSWORD and APIFY_TOKEN:
    APIFY_PROXY_PASSWORD = _apify_proxy_password_from_token()
APIFY_SEARCH = (os.environ.get("APIFY_SEARCH", "").strip().lower()
                or ("serp" if APIFY_PROXY_PASSWORD else "actor" if APIFY_TOKEN else "off"))
APIFY_SEARCH_ACTOR = os.environ.get("APIFY_SEARCH_ACTOR", "apify/google-search-scraper").strip().replace("/", "~")
APIFY_MAX_SEARCHES = int(os.environ.get("APIFY_MAX_SEARCHES", "") or "1000")  # ~1000 x $0.0045 = $4.50 on the free tier
APIFY_ROTATE = os.environ.get("APIFY_ROTATE", "1") != "0"
APIFY_ACTOR_WAIT = float(os.environ.get("APIFY_ACTOR_WAIT", "100") or "100")  # seconds one actor run may take
APIFY_ACTOR_MISSES = os.environ.get("APIFY_ACTOR_MISSES", "skip").strip().lower()  # skip | run
APIFY_ACTOR_MEMORY = int(os.environ.get("APIFY_ACTOR_MEMORY", "2048") or "2048")  # MB per actor run (account limit: 16 GB at once)
if os.environ.get("APIFY_KEEP_SERPER", "0") != "1" and APIFY_SEARCH != "off":
    SERPER_API_KEY = ""
_apify_used = {"searches": 0, "proxy_sessions": 0, "rotations": 0}
_apify_cache: Dict[str, List[str]] = {}
# proxy session of the company being looked up (one IP per company)
_proxy_session: "contextvars.ContextVar[str]" = contextvars.ContextVar("recyc_proxy_session", default="")
# actor mode: (task of the company's actor run, the searches it holds)
_apify_pending: "contextvars.ContextVar[Optional[Tuple[asyncio.Task, Set[str]]]]" = contextvars.ContextVar(
    "recyc_apify_pending", default=None)


def new_proxy_session() -> str:
    sid = base64.b32encode(os.urandom(10)).decode().lower().rstrip("=")
    _proxy_session.set(sid)
    _apify_used["proxy_sessions"] += 1
    return sid


# what goes through the proxy: search = free search engine pages only,
# pages = also company / directory pages, all = also the browser (Google Maps, hard pages)
# (APIFY_PROXY_SCOPE, so the normal worker's PROXY_SCOPE in the shared .env does not apply here)
PROXY_SCOPE = (os.environ.get("APIFY_PROXY_SCOPE") or "pages").strip().lower()
_PROXY_LEVELS = {"search": 1, "pages": 2, "all": 3}


def _make_proxy_url() -> str:
    if PROXY_URL:
        return PROXY_URL
    if not APIFY_PROXY_PASSWORD:
        return ""
    parts = []
    if APIFY_PROXY_GROUPS:
        parts.append("groups-" + "+".join(g.strip() for g in APIFY_PROXY_GROUPS.replace(",", "+").split("+") if g.strip()))
    if APIFY_PROXY_COUNTRY:
        parts.append("country-" + APIFY_PROXY_COUNTRY.upper())
    user = ",".join(parts) or "auto"
    return f"http://{user}:{quote(APIFY_PROXY_PASSWORD, safe='')}@proxy.apify.com:8000"


ACTIVE_PROXY = _make_proxy_url() if WORKER_EXTRAS else ""


def _apify_proxy_usable() -> bool:
    """Apify's free plan has no "Proxy external access": its proxy works only inside
    Apify's own actors. Checked once at start, so pages are not sent to a proxy that refuses them."""
    if not ACTIVE_PROXY or PROXY_URL:
        return True
    try:
        r = httpx.get("https://api.ipify.org?format=json", proxy=ACTIVE_PROXY, timeout=15)
        if r.status_code == 200:
            return True
        why = r.text[:120]
    except Exception as e:
        why = str(e)[:160] or type(e).__name__
    print(f"   [APIFY] proxy cannot be used from this PC ({why or 'refused'}). The free plan has no"
          " 'Proxy external access': pages are read directly, without a proxy.", flush=True)
    return False


if ACTIVE_PROXY and not _apify_proxy_usable():
    ACTIVE_PROXY = ""
    if APIFY_SEARCH == "serp" and APIFY_TOKEN:
        # the Google SERP proxy needs the same external access: search through the actor instead
        APIFY_SEARCH = "actor"
        print("   [APIFY] search switched to the actor (APIFY_SEARCH_ACTOR), which runs on Apify's side", flush=True)
_proxy_down_until = 0.0
_proxy_probe: Dict[str, float] = {"at": 0.0, "ok": 1.0}


def _proxy_reachable() -> bool:
    """Can the proxy server be reached at all? Checked at most once a minute."""
    if time.time() - _proxy_probe["at"] < 60:
        return bool(_proxy_probe["ok"])
    p = urlparse(ACTIVE_PROXY)
    try:
        socket.create_connection((p.hostname, p.port or 8000), timeout=2).close()
        ok = 1.0
    except OSError:
        ok = 0.0
    _proxy_probe.update(at=time.time(), ok=ok)
    return bool(ok)


def current_proxy() -> str:
    """The proxy address for this company: Apify's, with the company's own session
    (= its own IP) when APIFY_ROTATE is on."""
    if not ACTIVE_PROXY:
        return ""
    sid = _proxy_session.get()
    if PROXY_URL or not APIFY_ROTATE or not sid:
        return ACTIVE_PROXY
    p = urlparse(ACTIVE_PROXY)
    user = unquote(p.username or "auto")
    parts = [x for x in user.split(",") if x and x != "auto" and not x.startswith("session-")]
    parts.append(f"session-{sid}")
    return f"http://{','.join(parts)}:{p.password}@{p.hostname}:{p.port or 8000}"


def proxy_kw(level: str) -> Dict[str, Any]:
    """httpx client arguments for this kind of request: the proxy, or nothing."""
    if not ACTIVE_PROXY or time.time() < _proxy_down_until:
        return {}
    if _PROXY_LEVELS.get(level, 99) > _PROXY_LEVELS.get(PROXY_SCOPE, 1):
        return {}
    return {"proxy": current_proxy()}


def proxy_check_error(error: Optional[Exception] = None, status: int = 0) -> None:
    """Proxy refused or unreachable: go direct for 5 minutes, then try it again."""
    global _proxy_down_until
    if not ACTIVE_PROXY:
        return
    # a dead proxy shows up as an ordinary connect error: check the proxy itself
    dead = isinstance(error, (httpx.ConnectError, httpx.ConnectTimeout)) and not _proxy_reachable()
    if status == 407 or isinstance(error, httpx.ProxyError) or dead:
        if time.time() >= _proxy_down_until:
            why = "wrong password or no proxy credit left (407)" if status == 407 else error_reason(error)
            print(f"   [PROXY] proxy not working ({why}) - going direct for 5 min", flush=True)
        _proxy_down_until = time.time() + 300


def browser_proxy_kw() -> Dict[str, Any]:
    """Chromium launch argument when PROXY_SCOPE=all."""
    if not ACTIVE_PROXY or _PROXY_LEVELS.get(PROXY_SCOPE, 1) < _PROXY_LEVELS["all"]:
        return {}
    p = urlparse(ACTIVE_PROXY)
    out: Dict[str, Any] = {"server": f"{p.scheme or 'http'}://{p.hostname}:{p.port or 8000}"}
    if p.username:
        out["username"] = unquote(p.username)
    if p.password:
        out["password"] = unquote(p.password)
    return {"proxy": out}


async def search_api_request(method: str, url: str, timeout: float = 3.5, **kw) -> httpx.Response:
    """Paid search API call. If this network cannot reach the API and a proxy is
    set, the same call is tried once through the proxy."""
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            return await client.request(method, url, **kw)
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout):
        if not ACTIVE_PROXY or time.time() < _proxy_down_until:
            raise
        async with httpx.AsyncClient(timeout=max(timeout, 12), proxy=ACTIVE_PROXY) as client:
            return await client.request(method, url, **kw)


def _google_result_links(html: str) -> List[str]:
    """Result links of a Google results page (the page Apify's Google SERP proxy returns)."""
    links: List[str] = []
    soup = BeautifulSoup(html or "", "html.parser")
    for a in soup.select("a[href]"):
        href = a.get("href") or ""
        if href.startswith("/url?"):
            href = (parse_qs(urlparse(href).query).get("q") or parse_qs(urlparse(href).query).get("url") or [""])[0]
        if not href.startswith("http"):
            continue
        host = urlparse(href).netloc.lower()
        if not host or re.search(r"(?:^|\.)(?:google|gstatic|googleusercontent|youtube)\.[a-z.]+$", host):
            continue
        if not (a.find("h3") or a.find_parent(["h3"])):  # results carry their title in an h3
            continue
        if href not in links:
            links.append(href)
    return links


async def apify_search(query: str) -> Tuple[int, List[str], str]:
    """Google results through Apify: (HTTP status, links, page text for CAPTCHA checks).
    Status 0 means Apify search was not used."""
    if APIFY_SEARCH not in ("serp", "actor"):
        return 0, [], ""
    query = " ".join(query.split())
    if query in _apify_cache:
        return 200, list(_apify_cache[query]), ""
    pending = _apify_pending.get() if APIFY_SEARCH == "actor" else None
    if pending and query in pending[1]:
        # actor: the company's searches were sent together at the start (apify_prefetch)
        try:
            status, text = await asyncio.wait_for(asyncio.shield(pending[0]), timeout=APIFY_ACTOR_WAIT + 45)
        except asyncio.TimeoutError:
            return 0, [], ""
        if query in _apify_cache:
            return 200, list(_apify_cache[query]), ""
        return status, [], text
    if APIFY_SEARCH == "actor" and APIFY_ACTOR_MISSES != "run":
        return 0, [], ""  # not known at the start: one actor start per search would take ~1 min
    if _apify_used["searches"] >= APIFY_MAX_SEARCHES:
        if _apify_used["searches"] == APIFY_MAX_SEARCHES:
            print(f"   [APIFY] APIFY_MAX_SEARCHES={APIFY_MAX_SEARCHES} reached - no more Apify searches"
                  " until this worker restarts", flush=True)
            _apify_used["searches"] += 1
        return 0, [], ""
    _apify_used["searches"] += 1
    if APIFY_SEARCH == "serp":
        if not APIFY_PROXY_PASSWORD:
            return 0, [], ""
        serp_proxy = f"http://groups-GOOGLE_SERP:{quote(APIFY_PROXY_PASSWORD, safe='')}@proxy.apify.com:8000"
        async with httpx.AsyncClient(timeout=25, proxy=serp_proxy, follow_redirects=True) as client:
            # Apify's Google SERP proxy is called with plain http; it fetches Google itself
            r = await client.get("http://www.google.com/search",
                                 params={"q": query, "num": 10, "hl": "fr", "gl": "ca"})
        links = _google_result_links(r.text) if r.status_code == 200 else []
        if r.status_code == 200:
            _apify_cache[query] = links
        return r.status_code, links, r.text
    if not APIFY_TOKEN:
        return 0, [], ""
    status, text = await apify_actor_run([query])
    if query in _apify_cache:
        return 200, list(_apify_cache[query]), ""
    return status, [], text


async def apify_actor_run(queries: List[str]) -> Tuple[int, str]:
    """One actor run for several searches; the links of each go to _apify_cache.
    The run is started in the background and read when it ends or when APIFY_ACTOR_WAIT
    is up: pages finished by then are used (and paid), the rest of the run is stopped."""
    base = "https://api.apify.com/v2"
    tok = {"token": APIFY_TOKEN}
    t0 = time.time()
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            r = await client.post(f"{base}/acts/{APIFY_SEARCH_ACTOR}/runs",
                                  params={**tok, "memory": APIFY_ACTOR_MEMORY, "timeout": int(APIFY_ACTOR_WAIT) + 60},
                                  json={"queries": "\n".join(queries), "maxPagesPerQuery": 1, "resultsPerPage": 10,
                                        "countryCode": "ca", "languageCode": "fr", "mobileResults": False,
                                        "saveHtml": False, "saveHtmlToKeyValueStore": False})
            if r.status_code not in (200, 201):
                print(f"   [APIFY] actor refused: {apify_refusal(r.status_code, ' '.join(r.text.split()))}", flush=True)
                return r.status_code, r.text[:300]
            run = (r.json() or {}).get("data") or {}
            run_id, dataset_id = run.get("id"), run.get("defaultDatasetId")
            status = run.get("status")
            while status in ("READY", "RUNNING") and time.time() - t0 < APIFY_ACTOR_WAIT:
                wait = max(1, min(20, int(APIFY_ACTOR_WAIT - (time.time() - t0))))
                rr = await client.get(f"{base}/actor-runs/{run_id}", params={**tok, "waitForFinish": wait})
                status = ((rr.json() or {}).get("data") or {}).get("status", status)
            if status in ("READY", "RUNNING"):
                await client.post(f"{base}/actor-runs/{run_id}/abort", params=tok)
                print(f"   [APIFY] actor still busy after {int(APIFY_ACTOR_WAIT)}s - stopped, using the pages it finished",
                      flush=True)
            items_r = await client.get(f"{base}/datasets/{dataset_id}/items", params={**tok, "clean": "true"})
            items = items_r.json() if items_r.status_code == 200 else []
    except Exception as e:
        print(f"   [APIFY] actor run failed: {error_reason(e)}", flush=True)
        return 0, ""
    got: Dict[str, List[str]] = {}
    by_key = {" ".join(q.lower().split()): q for q in queries}
    for item in (items or []):
        term = str(((item.get("searchQuery") or {}).get("term")) or "").strip()
        bucket = got.setdefault(by_key.get(" ".join(term.lower().split()), term), [])
        for it in (item.get("organicResults") or []):
            u = it.get("url") or it.get("link") or ""
            if u.startswith("http") and u not in bucket:
                bucket.append(u)
    for q, links in got.items():
        _apify_cache[q] = links
    print(f"   [APIFY] actor answered {len(got)} of {len(queries)} searches in {int(time.time() - t0)}s, "
          f"{sum(len(v) for v in got.values())} links", flush=True)
    return 200, ""


def apify_prefetch(queries: List[str]) -> int:
    """Actor mode: send this company's searches in one actor run, in the background.
    Returns how many were sent."""
    if APIFY_SEARCH != "actor" or not APIFY_TOKEN:
        return 0
    todo = [q for q in dict.fromkeys(" ".join(q.split()) for q in queries if q and q.strip()) if q not in _apify_cache]
    room = APIFY_MAX_SEARCHES - _apify_used["searches"]
    todo = todo[:max(0, room)]
    if not todo:
        return 0
    _apify_used["searches"] += len(todo)
    _apify_pending.set((asyncio.create_task(apify_actor_run(todo)), set(todo)))
    return len(todo)


def apify_refusal(status: int, text: str) -> str:
    why = {401: "token not accepted", 402: "no Apify credit left", 403: "not allowed (plan or proxy group)",
           407: "proxy password not accepted / no proxy access", 429: "too many requests"}.get(status, "")
    return f"HTTP {status}" + (f" {why}" if why else "") + (f" - {text[:120]}" if text and status != 200 else "")


if WORKER_EXTRAS and (BRAVE_API_KEY or SERPER_API_KEY or GOOGLE_CSE_KEY or ACTIVE_PROXY):
    _apis = [n for n, k in (("Brave", BRAVE_API_KEY), ("Serper", SERPER_API_KEY), ("Google CSE", GOOGLE_CSE_KEY)) if k]
    _px = ("none" if not ACTIVE_PROXY else
           ("Apify" if not PROXY_URL else urlparse(PROXY_URL).hostname) + f", used for: {PROXY_SCOPE}")
    print(f"   [SETUP] search APIs: {', '.join(_apis) or 'none (free engines)'} · proxy: {_px}", flush=True)
print(f"   [APIFY] search: {APIFY_SEARCH}" + (f" (actor {APIFY_SEARCH_ACTOR})" if APIFY_SEARCH == "actor" else "")
      + f" · proxy: {'yes' if ACTIVE_PROXY else 'no (needs a paid plan with external access)' if APIFY_PROXY_PASSWORD else 'no (set APIFY_TOKEN)'}"
      + f" · new IP per company: {'yes' if APIFY_ROTATE and ACTIVE_PROXY and not PROXY_URL else 'no'}"
      + f" · max searches: {APIFY_MAX_SEARCHES}", flush=True)

COMMON_CONTACT_PATHS = ("/contact", "/contactez-nous", "/nous-joindre", "/a-propos", "/equipe", "/about", "/about-us", "/team")

# --- search engine timeouts, skipping dead engines, per-company counts
import contextvars

SEARCH_TIMEOUT = max(3.5, float(os.environ.get("SEARCH_TIMEOUT_SECONDS", "8")))
_engine_health: Dict[str, Dict[str, float]] = {}
_search_stats: "contextvars.ContextVar[Optional[Dict[str, Dict[str, int]]]]" = contextvars.ContextVar(
    "recyc_search_stats", default=None)
# per company: the batch's "Serper.dev search" box (on unless the batch unticks it)
_serper_on: "contextvars.ContextVar[bool]" = contextvars.ContextVar("recyc_serper_on", default=True)


def serper_refusal(r: Any) -> str:
    """Why Serper said no, in words (bad key, credits used up, too many requests)."""
    try:
        detail = str((r.json() or {}).get("message") or "")[:120]
    except Exception:
        detail = (getattr(r, "text", "") or "")[:120]
    code = getattr(r, "status_code", 0)
    why = {400: "bad request / no credits left", 401: "API key not accepted", 403: "API key not accepted or out of credits",
           429: "too many requests (rate limit)"}.get(code, "server error" if code >= 500 else "unexpected answer")
    return f"HTTP {code} {why}" + (f" - {detail}" if detail else "")


def _google_wrapped(url: str) -> bool:
    host = urlparse(url or "").netloc.lower()
    path = urlparse(url or "").path.lower()
    return bool(re.search(r"(?:^|\.)google\.[a-z.]+$", host)) and path in ("/goto", "/url", "/aclk")


async def unwrap_google_link(url: Optional[str], depth: int = 0) -> Optional[str]:
    """Serper's Maps listings sometimes give the website as a Google redirect
    (google.com/goto?url=...). Returns the site it leads to, or None."""
    if not url or not _google_wrapped(url):
        return url
    for key in ("url", "q", "adurl"):
        for v in parse_qs(urlparse(url).query).get(key, []):
            if v.startswith("http") and not _google_wrapped(v):
                return v
    try:
        async with httpx.AsyncClient(timeout=8, follow_redirects=False, headers={"User-Agent": UA}) as client:
            r = await client.get(url)
        target = r.headers.get("location") or ""
        if not target and r.text:
            m = re.search(r"""(?:URL=|href=["']?)(https?://[^"'\s>]+)""", r.text, re.IGNORECASE)
            target = m.group(1) if m else ""
        target = target.replace("&amp;", "&")
        if target.startswith("http"):
            if not _google_wrapped(target):
                return target
            if depth < 2:
                return await unwrap_google_link(target, depth + 1)
    except Exception as e:
        print(f"   [MAPS] website link from Google could not be followed: {error_reason(e)}", flush=True)
    return None


async def serper_places(query: str) -> Optional[Dict[str, Any]]:
    """Google Maps listing through Serper, same shape as the browser Maps result.
    None when Serper is not set up, unticked, or has no usable listing."""
    if not (WORKER_EXTRAS and SERPER_API_KEY and _serper_on.get()):
        return None
    try:
        r = await search_api_request(
            "POST", "https://google.serper.dev/places", timeout=12,
            json={"q": query, "gl": "ca", "hl": "fr"},
            headers={"X-API-KEY": SERPER_API_KEY, "Content-Type": "application/json"},
        )
    except Exception as e:
        print(f"   [SEARCH] serper places (google maps): {query[:90]!r} -> failed: {error_reason(e)}", flush=True)
        return None
    if r.status_code != 200:
        print(f"   [SEARCH] serper places (google maps): {query[:90]!r} -> refused: {serper_refusal(r)}", flush=True)
        return None
    print(f"   [SEARCH] serper places (google maps): {query[:90]!r} -> "
          f"{len(r.json().get('places') or [])} listing(s)", flush=True)
    found = []
    for p in (r.json().get("places") or [])[:5]:
        phone = p.get("phoneNumber") or ""
        res = {"title": p.get("title"), "address": p.get("address"),
               "phone": phone if re.search(r"\d{3}.*\d{4}", phone) else None,
               "website": p.get("website"), "via": "serper"}
        if res["website"] and _google_wrapped(res["website"]):
            real = await unwrap_google_link(res["website"])
            print(f"   [MAPS] website behind Google's link: {real or 'not found'}", flush=True)
            res["website"] = real
        if res["address"] or res["phone"] or res["website"]:
            res["html"] = (f"Serper places: {res['title'] or ''} | {res['address'] or ''} | "
                           f"{res['phone'] or ''} | {res['website'] or ''}")
            found.append(res)
    if not found:
        return None
    # first listing, plus the others so the caller can pick the one that is this company
    return {**found[0], "candidates": found}


def _search_timeout() -> float:
    return SEARCH_TIMEOUT if WORKER_EXTRAS else 3.5


def _stat(engine: str, key: str, n: int = 1) -> None:
    stats = _search_stats.get()
    if stats is not None:
        row = stats.setdefault(engine, {"calls": 0, "links": 0, "empty": 0, "http_error": 0,
                                        "timeout": 0, "unreachable": 0, "skipped": 0, "captcha": 0})
        row[key] = row.get(key, 0) + n


def _engine_allowed(engine: str) -> bool:
    if not WORKER_EXTRAS:
        return True
    h = _engine_health.get(engine)
    if h and h.get("skip_until", 0) > time.time():
        _stat(engine, "skipped")
        return False
    return True


def _engine_answered(engine: str, status: int, new_links: int, html: str = "") -> None:
    if not WORKER_EXTRAS:
        return
    if status == 407:
        proxy_check_error(status=407)
    _engine_health.pop(engine, None)
    _stat(engine, "calls")
    _stat(engine, "links", new_links)
    kind = captcha_kind(html) if new_links == 0 and html else None
    if kind or status == 429:
        _stat(engine, "captcha")
        print(f"   [SEARCH] {engine}: {'CAPTCHA detected (' + kind + ')' if kind else 'rate limited (429)'}"
              f" - no results from this engine", flush=True)
        _engine_refused(engine, f"CAPTCHA ({kind})" if kind else "rate limited (429)")
    elif status != 200:
        _stat(engine, "http_error")
        _engine_refused(engine, HTTP_REASONS.get(status, f"HTTP error {status}"))
    else:
        _engine_refusals.pop(engine, None)
        if new_links == 0:
            _stat(engine, "empty")


# host -> (until, why): sites that refused the browser too. For 30 minutes
# their pages are not retried in the browser, so the per-company retries go
# to pages that can still be read (the company's own site first of all).
_browser_refused: Dict[str, Tuple[float, str]] = {}


def remember_browser_refusal(host: str, why: str) -> None:
    if host:
        _browser_refused[host] = (time.time() + 1800, why)


# Batch option "save Serper credits": a social search (site:facebook.com ...) that found
# nothing for 12 companies in a row is skipped for the next 40 companies, then tried again.
SOCIAL_SAVER_EMPTY_RUN = 12
SOCIAL_SAVER_PAUSE = 40
_social_yield: Dict[str, Dict[str, int]] = {}


def social_search_paused(key: str) -> Optional[str]:
    st = _social_yield.get(key)
    if st and st.get("skip_left", 0) > 0:
        st["skip_left"] -= 1
        return (f"the last {SOCIAL_SAVER_EMPTY_RUN} searches found nothing; "
                f"tried again after {st['skip_left']} more companies")
    return None


def note_social_search(key: str, gave_something: bool) -> bool:
    """Counts empty social searches in a row. True when the search has just been paused."""
    st = _social_yield.setdefault(key, {"empty_in_a_row": 0, "skip_left": 0})
    if gave_something:
        st["empty_in_a_row"] = 0
        return False
    st["empty_in_a_row"] += 1
    if st["empty_in_a_row"] >= SOCIAL_SAVER_EMPTY_RUN:
        st["empty_in_a_row"] = 0
        st["skip_left"] = SOCIAL_SAVER_PAUSE
        return True
    return False


# Facebook answers "bad request (400)" to every page on some networks. After 3 in a
# row its pages are not requested for 30 minutes, then tried again.
_facebook_refusals: Dict[str, float] = {"in_a_row": 0, "skip_until": 0}


def is_facebook_host(host: str) -> bool:
    return host == "facebook.com" or host.endswith(".facebook.com")


def facebook_paused() -> Optional[str]:
    left = _facebook_refusals["skip_until"] - time.time()
    if left > 0:
        return (f"Facebook answered 'bad request' to the last 3 pages from this network; "
                f"its pages are skipped for {max(1, int(left // 60))} more min")
    return None


def note_facebook_answer(hurdle: Optional[str]) -> bool:
    """Counts Facebook refusals in a row. True when Facebook has just been paused."""
    if hurdle and "bad request" in hurdle:
        _facebook_refusals["in_a_row"] += 1
        if _facebook_refusals["in_a_row"] >= 3:
            _facebook_refusals["in_a_row"] = 0
            _facebook_refusals["skip_until"] = time.time() + 1800
            return True
    else:
        _facebook_refusals["in_a_row"] = 0
    return False


def browser_cannot_help(host: str, first_hurdle: str) -> Optional[str]:
    """Why a browser retry would be wasted on this page (None = worth trying)."""
    if "999" in first_hurdle or host.endswith("linkedin.com"):
        return "LinkedIn refuses visitors who are not logged in (code 999); the browser is refused the same way"
    if "page not found" in first_hurdle or "404" in first_hurdle:
        return "the page does not exist; the browser would get the same answer"
    if "file, not a page" in first_hurdle or "blocked list" in first_hurdle:
        return first_hurdle
    if host == "canada411.ca" or host.endswith(".canada411.ca"):
        return ("Canada411 refuses automated visitors, and in the browser its pages had nothing usable "
                "either (0 of 173 in the last test run)")
    seen = _browser_refused.get(host)
    if seen and seen[0] > time.time():
        mins = max(1, int((time.time() - (seen[0] - 1800)) / 60))
        return f"{host} also refused the browser {mins} min ago ({seen[1]})"
    return None


# engine -> refusals in a row (CAPTCHA, 403, 5xx...). Three in a row = the engine
# does not serve this network right now: stop asking it for 10 minutes.
_engine_refusals: Dict[str, int] = {}


def _engine_refused(engine: str, why: str) -> None:
    if engine in ("serper", "brave-api", "searxng"):
        return  # keyed / own services: their refusals are logged per request, never paused
    n = _engine_refusals.get(engine, 0) + 1
    _engine_refusals[engine] = n
    if n >= 3:
        _engine_refusals[engine] = 0
        _engine_health.setdefault(engine, {"fails": 0, "skip_until": 0})["skip_until"] = time.time() + 600
        print(f"   [SEARCH] {engine} refused 3 searches in a row (last: {why}) - skipped for 10 min", flush=True)


def _engine_failed(engine: str, error: Exception) -> None:
    if not WORKER_EXTRAS:
        return
    proxy_check_error(error)
    _stat(engine, "calls")
    if isinstance(error, (httpx.ConnectError, httpx.ConnectTimeout)):
        _stat(engine, "unreachable")
        h = _engine_health.setdefault(engine, {"fails": 0, "skip_until": 0})
        h["fails"] += 1
        if h["fails"] >= 3:  # e.g. blocked on this network: stop wasting time for 10 min
            h["fails"], h["skip_until"] = 0, time.time() + 600
            print(f"   [SEARCH] {engine} cannot be reached from this network - skipped for 10 min", flush=True)
    elif isinstance(error, httpx.TimeoutException):
        _stat(engine, "timeout")
        _engine_refused(engine, "too slow (timeout)")
    else:
        _stat(engine, "http_error")
        _engine_refused(engine, error_reason(error))


def search_summary(stats: Optional[Dict[str, Dict[str, int]]]) -> Optional[str]:
    """One log line: what each engine returned for this company."""
    if not stats:
        return None
    parts, total = [], 0
    for engine, r in stats.items():
        total += r.get("links", 0)
        bits = [f"{r.get('calls', 0)} searches", f"{r.get('links', 0)} links"]
        for key, label in (("captcha", "CAPTCHA / rate limit"), ("empty", "no results"), ("unreachable", "unreachable"), ("timeout", "too slow"),
                           ("http_error", "errors"), ("skipped", "skipped")):
            if r.get(key):
                bits.append(f"{r[key]} {label}")
        parts.append(f"{engine}: " + ", ".join(bits))
    line = "Search engines -> " + " | ".join(parts)
    if total == 0:
        line += " | NO search results at all: this network is probably blocked or throttled by the search engines"
    return line


# --- Quebec / Canada
FOREIGN_TLDS_OK = {"ca", "co", "io", "ai", "me", "tv", "app", "biz", "info", "net", "org", "com", "quebec"}
FOREIGN_SIGNAL_RE = re.compile(
    r"(\+\s?(?:44|33|49|61|64|353|34|39|31|32|41|91|86)\b[\s\d().-]{6,}"   # UK/EU/AU/IN/CN phone numbers
    r"|\b(?:united kingdom|england|scotland|wales|royaume-uni|deutschland|nederland|australia)\b"
    r"|\b[A-Z]{1,2}\d[A-Z\d]?\s\d[A-Z]{2}\b)",                                # UK postcodes (EC2A 4NE)
    re.IGNORECASE,
)
QUEBEC_SIGNAL_RE = re.compile(
    r"(\b[GHJ]\d[A-Z][\s-]?\d[A-Z]\d\b"                                      # Quebec postal codes
    r"|\(?\b(?:418|581|367|450|579|514|438|819|873)\)?[\s.-]?\d{3}[\s.-]?\d{4}\b"  # Quebec phone numbers
    r"|\bqu[ée]bec\b|\bmontr[ée]al\b|\bQC\b)",
    re.IGNORECASE,
)
CANADA_POSTAL_RE = re.compile(r"\b[ABCEGHJ-NPRSTVXY]\d[A-Z][\s-]?\d[A-Z]\d\b", re.IGNORECASE)
FOREIGN_LOCALE_SEGMENTS = {
    "de", "es", "it", "nl", "pt", "pl", "sv", "da", "fi", "no", "ru", "ja", "zh", "ko", "ar", "tr", "cs",
    "en-gb", "en-uk", "uk", "en-au", "en-us", "fr-fr", "fr-be", "fr-ch", "de-de", "de-ch", "es-es", "it-it",
    "nl-nl", "pt-br", "pt-pt", "zh-cn", "ja-jp",
}


def foreign_site_reason(domain: str, page_text: str) -> Optional[str]:
    """Reason a site looks foreign, or None."""
    host = (domain or "").lower()
    tld = host.rsplit(".", 1)[-1] if "." in host else ""
    if tld and tld not in FOREIGN_TLDS_OK and (len(tld) == 2 or host.endswith((".co.uk", ".com.au"))):
        return f"foreign country domain (.{tld})"
    text = page_text or ""
    foreign = FOREIGN_SIGNAL_RE.findall(text)
    if foreign and not QUEBEC_SIGNAL_RE.search(text) and not CANADA_POSTAL_RE.search(text) \
            and not CANADA_RE.search(text):
        return f"site shows foreign addresses/phones ({str(foreign[0]).strip()[:30]}) and nothing in Quebec/Canada"
    return None


def is_crawl_trap(url: str) -> bool:
    """Links that only lead to more of themselves: ?from_page=...%3Ffrom_page%3D..., locale switchers."""
    if len(url) > 300:
        return True
    low = url.lower()
    if low.count("from_page") + low.count("from%3d") + low.count("redirect") > 1:
        return True
    if low.count("%25") >= 3 or low.count("%3f") >= 2:
        return True  # a URL encoded inside a URL inside a URL
    return any(k in low for k in ("locale_preferences", "set_locale", "currency=", "/cart?", "/login?", "/signin?"))


def is_foreign_locale_path(url: str) -> bool:
    """/de/, /en-gb/ ... sections of international sites."""
    first = urlparse(url).path.strip("/").split("/", 1)[0].lower()
    return first in FOREIGN_LOCALE_SEGMENTS


HEADING_NAME_WORDS = {
    "who", "we", "are", "our", "us", "about", "meet", "team", "the", "nous", "qui", "sommes", "notre",
    "nos", "equipe", "équipe", "external", "relations", "contact", "contactez", "services", "join",
    "welcome", "bienvenue", "mission", "careers", "carrieres", "carrières", "news", "nouvelles",
}


def is_heading_not_person(name: str, company: str) -> bool:
    """Page headings or the company name picked up as a person."""
    words = [w for w in re.split(r"[^a-zà-ÿ]+", (name or "").lower()) if w]
    if not words or is_institutional_name(name):
        return False
    if sum(1 for w in words if w in HEADING_NAME_WORDS) >= max(1, len(words) - 1):
        return True
    company_words = set(re.split(r"[^a-z0-9]+", deaccent(LEGAL_SUFFIX_RE.sub(" ", company or "").lower())))
    return all(deaccent(w) in company_words for w in words)


_OBF_SEP_AT = r"\s*(?:\[|\(|\{)\s*(?:at|arobase|@)\s*(?:\]|\)|\})\s*"
_OBF_SEP_DOT = r"\s*(?:\[|\(|\{)\s*(?:dot|point|\.)\s*(?:\]|\)|\})\s*"
OBFUSCATED_EMAIL_RE = re.compile(
    r"([A-Za-z0-9._%+\-]{2,64})" + _OBF_SEP_AT +
    r"([A-Za-z0-9\-]{1,63}(?:(?:" + _OBF_SEP_DOT + r"|\.)[A-Za-z0-9\-]{1,63}){1,4})",
    re.IGNORECASE,
)


def _jsonld_nodes(data: Any):
    if isinstance(data, list):
        for item in data:
            yield from _jsonld_nodes(item)
    elif isinstance(data, dict):
        yield data
        for value in data.values():
            if isinstance(value, (list, dict)):
                yield from _jsonld_nodes(value)


def _jsonld_types(node: Dict[str, Any]) -> Set[str]:
    t = node.get("@type")
    values = t if isinstance(t, list) else [t]
    return {str(v).lower() for v in values if v}


def _first_str(value: Any) -> str:
    if isinstance(value, list):
        value = value[0] if value else ""
    return value.strip() if isinstance(value, str) else ""


def extract_page_extras(page_html: str) -> Dict[str, List[Any]]:
    """Obfuscated emails, tel: links and JSON-LD from one page."""
    out: Dict[str, List[Any]] = {"emails": [], "phones": [], "people": [], "found": []}
    if not page_html:
        return out
    try:
        soup = BeautifulSoup(page_html, "html.parser")

        # "jean [at] firme [dot] ca"
        text = soup.get_text(" ", strip=True)
        obf = []
        for m in OBFUSCATED_EMAIL_RE.finditer(text):
            dom = re.sub(_OBF_SEP_DOT, ".", m.group(2), flags=re.IGNORECASE)
            obf.append(f"{m.group(1)}@{dom}")
        obf = clean_emails(obf)
        if obf:
            out["emails"] += obf
            out["found"].append("obfuscated_email")

        # tel: links
        tel_phones = []
        for a in soup.select('a[href^="tel:"], a[href^="TEL:"]'):
            tel_phones += extract_valid_phones(unquote(a.get("href", "")[4:]))
        if tel_phones:
            out["phones"] += tel_phones
            out["found"].append("tel_links")

        # JSON-LD Person / Organization
        counts_before = len(out["emails"]) + len(out["phones"])
        for script in soup.find_all("script", attrs={"type": re.compile(r"ld\+json", re.I)}):
            try:
                data = json.loads(script.string or script.get_text() or "")
            except Exception:
                continue
            for node in _jsonld_nodes(data):
                email = _first_str(node.get("email")).replace("mailto:", "").strip()
                phone = _first_str(node.get("telephone"))
                if "person" in _jsonld_types(node):
                    name = clean_person_name(_first_str(node.get("name")))
                    if name and is_valid_person_name(name):
                        person_email = (clean_emails([email]) or [None])[0] if email else None
                        person_phone = (extract_valid_phones(phone) or [None])[0] if phone else None
                        out["people"].append({
                            "name": name,
                            "title": _first_str(node.get("jobTitle")) or "Executive",
                            "email": person_email,
                            "phone": person_phone,
                        })
                if email:
                    out["emails"] += clean_emails([email])
                if phone:
                    out["phones"] += extract_valid_phones(phone)
        if out["people"] or len(out["emails"]) + len(out["phones"]) > counts_before:
            out["found"].append("json_ld")
    except Exception as e:
        print(f"   [EXTRAS] skipped on one page: {e}", flush=True)
    return out


# --- Block pages, junk addresses, wrong-company checks
# "Access Denied" / "Request Rejected" pages carry the firewall vendor's address.
BLOCK_PAGE_STRONG_RE = re.compile(
    r"(errors\.edgesuite\.net|you don't have permission to access|the requested url was rejected"
    r"|incapsula incident|sucuri website firewall|cf-browser-verification|captcha-delivery\.com"
    r"|site-firewall@|/blocked\.html)",
    re.IGNORECASE,
)
BLOCK_PAGE_TITLE_RE = re.compile(
    r"<title>\s*(access denied|request rejected|attention required!?\s*\|\s*cloudflare|just a moment"
    r"|403 forbidden|forbidden|blocked|site blocked|not acceptable!?|security check)\s*</title>",
    re.IGNORECASE,
)


def is_block_page(html: str) -> bool:
    if not html:
        return False
    head = html[:8000]
    if BLOCK_PAGE_STRONG_RE.search(head):
        return True
    return bool(BLOCK_PAGE_TITLE_RE.search(head)) and len(html) < 20000


EXTRA_BAD_EMAIL_LOCALS = (
    "site-firewall", "firewall", "abuse", "postmaster", "hostmaster", "mailer-daemon", "noreply",
    "no-reply", "donotreply", "do-not-reply", "dmca", "spam",
)
EXTRA_BAD_EMAIL_DOMAINS = (
    "d2cmedia.ca", "d2cmedia.com", "wix.com", "squarespace.com", "weebly.com", "pixelspread.com",
    "rci.rogers.com", "mailchimp.com", "hubspot.com", "googlegroups.com", "sentry-next.wixpress.com",
)
FAKE_EMAIL_TLDS = {
    "type", "value", "prototype", "length", "aspx", "asp", "jsp", "avif", "bmp", "eot", "webm", "mjs",
    "version", "png", "jpg", "jpeg", "gif", "svg", "webp", "js", "css", "json", "php", "html", "htm",
    "local", "localhost", "test", "example", "invalid", "min", "map", "woff", "woff2", "ttf", "ico",
    "pdf", "zip", "mp4", "mp3", "lock", "txt", "xml",
}


# Form placeholders printed on pages: jean.dupont@exemple.com, votre@courriel.com, info@e-mail.com
PLACEHOLDER_EMAIL_DOMAIN_RE = re.compile(
    r"^(?:e-?mail|courriel|example|exemple|domain|domaine|yourdomain|your-domain|votredomaine|votre-domaine|"
    r"votresite|monsite|mysite|yoursite|website|siteweb|company|compagnie|entreprise|placeholder|test|sample|"
    r"email-address|adresse)\.[a-z.]+$"
)
PLACEHOLDER_EMAIL_LOCAL_RE = re.compile(
    r"^(?:jean\.?dupont|jdupont|john\.?doe|jane\.?doe|johndoe|janedoe|john\.?smith|first\.?last|"
    r"firstname(?:\.?lastname)?|lastname|prenom(?:\.?nom)?|nom(?:\.?prenom)?|"
    r"votre(?:\.?nom|\.?courriel|\.?email|adresse|nom|courriel|email)?|your(?:\.?name|\.?email|name|email)?|"
    r"nom|name|user(?:name)?|utilisateur|test|testing|sample|exemple|example|someone|quelquun|xxx+|abc|demo|dummy)$"
    r"|^(?:votre|your|nom|prenom|firstname|lastname)[._-]"
)


def is_placeholder_email(e: str) -> bool:
    local, _, dom = e.lower().partition("@")
    if not local or not dom:
        return True
    if re.match(r"^\d+x\.", dom):
        return True  # logo@2x.png
    return bool(PLACEHOLDER_EMAIL_DOMAIN_RE.match(dom) or PLACEHOLDER_EMAIL_LOCAL_RE.search(local))


def extras_email_ok(e: str) -> bool:
    """Drop firewall / vendor mailboxes, file names and broken encodings."""
    if not e.isascii():
        return False  # cuisine@cabcontrecœur.ca: broken encoding of a real address
    local, _, dom = e.partition("@")
    if dom.rsplit(".", 1)[-1] in FAKE_EMAIL_TLDS:
        return False  # v@build.version
    if is_placeholder_email(e):
        return False
    if any(local == b or local.startswith(b) for b in EXTRA_BAD_EMAIL_LOCALS):
        return False
    if any(dom == d or dom.endswith("." + d) for d in EXTRA_BAD_EMAIL_DOMAINS):
        return False
    return True


ROLE_LOCAL_WORDS = {
    "coordo", "coordination", "coordonnateur", "coordonnatrice", "coordinator", "gerant", "gerante",
    "gerance", "direction", "directeur", "directrice", "director", "president", "presidente", "adjoint",
    "adjointe", "reception", "accueil", "comptabilite", "compta", "facturation", "billing", "paie",
    "payroll", "rh", "hr", "ventes", "vente", "sales", "service", "services", "support", "admin",
    "administration", "secretariat", "secretaire", "benevole", "benevoles", "benevolat", "cuisine",
    "boutique", "magasin", "atelier", "production", "logistique", "achat", "achats", "commande",
    "commandes", "soumission", "soumissions", "estimation", "info", "contact", "bonjour", "hello",
    "marketing", "communications", "comm", "media", "presse", "emploi", "emplois", "carriere",
    "carrieres", "jobs", "careers", "rdv", "reservation", "reservations", "reserver", "customers",
    "customer", "clients", "clientele", "pixel", "facebook", "webmaster", "general", "bureau", "office",
    "team", "equipe", "relations", "nations", "it", "tech", "informatique", "agentweb", "web",
    "projets", "projects", "inquiries", "inquiry", "demandes", "pieces", "parts", "used", "location",
}
SURNAME_ONSETS = {
    "bl", "br", "ch", "cl", "cr", "dr", "fl", "fr", "gl", "gn", "gr", "kh", "kl", "kr", "ph", "pl", "pr",
    "ps", "qu", "sc", "sh", "sk", "sl", "sm", "sn", "sp", "st", "sv", "sw", "th", "tr", "ts", "vl", "vr",
    "wh", "wr", "zh",
}
_VOWELS = set("aeiouy")


def is_role_mailbox_local(local: str) -> bool:
    """coordo@, gerante@ ... are shared mailboxes, not people."""
    parts = [p for p in re.split(r"[._\-+]", local.lower()) if p]
    if any(p in ROLE_LOCAL_WORDS for p in parts):
        return True
    return any(local.startswith(w) for w in ROLE_LOCAL_WORDS if len(w) >= 5)


# trades and departments that show up glued to other words (ndestimating@, fleuriste@)
MAILBOX_TRADE_WORDS = (
    "estimat", "subcontract", "soustrait", "ethics", "ethique", "fleuris", "florist", "comptab",
    "accounting", "payable", "receivable", "reception", "factur", "soumission", "commande", "marketing",
    "ressources", "recrut", "carriere", "career", "purchas", "dispatch", "shipping", "expedition",
    "livraison", "warranty", "garantie", "safety", "securite", "quality", "qualite", "restaurant",
    "resto", "cafe", "boulang", "patisser", "pizzeria", "traiteur", "clinique", "clinic", "dentaire",
    "dental", "pharma", "garage", "salon", "studio", "boutique", "atelier", "bistro", "epicerie",
    "inscription", "admission", "membership", "booking", "orders", "invoice", "projet", "project",
)


def mailbox_is_not_a_person(local: str, domain: str) -> bool:
    """rosecafe@rose.ca, fleuriste@..., ndestimating@... are not people."""
    bare = re.sub(r"[^a-z]", "", local.lower())
    if any(w in bare for w in MAILBOX_TRADE_WORDS):
        return True
    label = re.sub(r"[^a-z]", "", (domain or "").lower().split(".")[0])
    if len(label) >= 4 and label in bare:
        rest = bare.replace(label, "", 1)
        # jdalton@dalton.ca is still a person, rosecafe@rose.ca is not
        if rest and len(rest) > 1 and rest not in COMMON_FIRST_NAMES:
            return True
    if len(bare) >= 4 and len(label) >= 4 and bare in label:
        return True  # the mailbox is just the company name
    return False


def word_in(word: str, text: str) -> bool:
    """Whole-word mention: 'sports' is not in 'sportshopen', 'inter' is not in 'internet'."""
    return re.search(r"(?<![a-z0-9])" + re.escape(word) + r"(?![a-z0-9])", text) is not None


def plausible_surname(surname: str) -> bool:
    """Rejects things like 'tmav' (itmav@)."""
    s2 = surname.lower()
    if len(s2) < 3 or not any(c in _VOWELS for c in s2):
        return False
    if s2[0] not in _VOWELS and s2[1] not in _VOWELS and s2[:2] not in SURNAME_ONSETS:
        return False
    if s2[0] in _VOWELS and s2[1] == s2[0]:
        return False
    return True


SEARCH_ENGINE_NOISE_HOSTS = (
    "twitter.com", "x.com", "mastodon", "github.com", "apps.apple.com", "play.google.com",
    "chrome.google.com", "addons.mozilla.org",
)
NAME_STOPWORDS = {
    "inc", "ltee", "ltd", "les", "des", "de", "du", "la", "le", "et", "and", "the", "of", "canada",
    "quebec", "association", "centre", "center", "groupe", "group", "gestion", "services", "service",
    "compagnie", "entreprises", "entreprise", "corporation", "corp", "cie", "enr", "senc", "volet",
    "milieu", "familial", "marque", "commerce",
}


def name_tokens(*names: str) -> Set[str]:
    out: Set[str] = set()
    for n in names:
        for w in re.split(r"[^a-z0-9]+", deaccent(n or "")):
            if len(w) >= 3 and w not in NAME_STOPWORDS and w not in GENERIC_BUSINESS_WORDS and not w.isdigit():
                out.add(w)
    return out


def maps_place_matches(company: str, trade_names: List[str], place_title: Optional[str], host: str) -> bool:
    """Maps sometimes returns the business next door."""
    if not place_title:
        return True
    tokens = name_tokens(company, *trade_names)
    if tokens & name_tokens(place_title):
        return True
    # 3-letter initials match too much ("abc" is in "cabcontrecoeur")
    host_base = host.lower().replace("www.", "").split(".")[0].replace("-", "")
    return any(len(t) >= 4 and t in host_base for t in tokens)


MAPS_LEGAL_WORDS = {"inc", "ltee", "limitee", "ltd", "limited", "corp", "corporation", "enr", "senc", "cie"}
POSTAL_RE = re.compile(r"\b([A-Za-z]\d[A-Za-z])\s?\d[A-Za-z]\d\b")


def maps_listing_is_company(company: str, trade_names: List[str], title: Optional[str],
                            address: Optional[str], postal_code: Optional[str],
                            website: Optional[str] = None, city: Optional[str] = None,
                            known_domain: Optional[str] = None) -> Tuple[bool, str]:
    """Strict check before a Maps listing's address / phone / website is kept:
    the listing name and the company name must be the same words (one may have
    fewer), and when both have a postal code the area (first 3 characters) must agree.
    A listing at exactly the company's postal code may use the other language's name
    (Meubles Delta / Delta Furniture) if they still share a distinctive word.
    Businesses move: a listing with the exact company name in another postal area
    is kept when something confirms it (same city, its website is the known domain,
    or the website carries the company name). The second value then says so."""
    m_in = POSTAL_RE.search(postal_code or "")
    m_place = POSTAL_RE.search(address or "")
    same_postal = bool(m_in and m_place and
                       m_in.group(0).replace(" ", "").upper() == m_place.group(0).replace(" ", "").upper())
    names = [name_tokens(n) - MAPS_LEGAL_WORDS for n in (company, *trade_names) if n]
    same_words = True
    if title:
        place = name_tokens(title) - MAPS_LEGAL_WORDS
        same_words = any(n and (n <= place or place <= n) for n in names)
        shared_word = any(len(w) >= 4 for n in names for w in (n & place))
        if not place or not (same_words or (same_postal and shared_word)):
            return False, f"name '{title}' is not the company name"
    if m_in and m_place and m_in.group(1).upper() != m_place.group(1).upper():
        moved = f"postal code {m_place.group(0)} is not in the company's area ({m_in.group(0)})"
        if not (title and same_words):
            return False, moved
        host = urlparse(website or "").netloc.lower().replace("www.", "")
        host_base = host.split(".")[0].replace("-", "")
        low_addr = deaccent(address or "")
        city_words = [w for w in re.split(r"[^a-z]+", deaccent(city or "")) if len(w) >= 4 and w not in ("saint", "sainte")]
        if host and known_domain and host == known_domain.lower().replace("www.", ""):
            proof = f"its website is the company's known domain {host}"
        elif host_base and any(len(t) >= 5 and t in host_base for n in names for t in n):
            proof = f"its website {host} carries the company name"
        elif city_words and all(w in low_addr for w in city_words):
            proof = f"it is still in {city}"
        else:
            return False, moved
        return True, (f"company has probably moved: Google Maps lists it at {address} "
                      f"(file: {m_in.group(0)}), accepted because {proof}")
    return True, ""


def locality_ok(text: str, city: Optional[str]) -> bool:
    """Site mentions Quebec or the company's city."""
    if QUEBEC_SIGNAL_RE.search(text or ""):
        return True
    low = deaccent(text or "")
    for w in re.split(r"[^a-z]+", deaccent(city or "")):
        if len(w) >= 4 and w not in ("saint", "sainte") and w in low:
            return True
    return False


# --- Other names, domain guesses, registries
PARKED_RE = re.compile(
    r"(domain (?:is )?for sale|buy this domain|this domain may be for sale|sedoparking|hugedomains"
    r"|afternic|dan\.com/buy|parked (?:free|domain)|domain parking|is parked|ce domaine est [àa] vendre)",
    re.IGNORECASE,
)
GUESS_RARE_TLDS = (".net", ".group", ".co", ".org", ".info", ".studio", ".quebec", ".design", ".tech")
NAME_FILLER = {"des", "les", "aux", "pour", "the", "and", "par", "inc", "ltee", "de", "du", "la", "le", "et", "of", "en"}
# too common to stand alone as a domain (studio.com, location.ca ...)
GUESS_SKIP_WORDS = {
    "studio", "studios", "location", "audio", "visuel", "video", "design", "media", "digital", "tech",
    "group", "global", "international", "express", "plus", "pro", "distribution", "distributions",
    "production", "productions", "import", "export", "nord", "sud", "est", "ouest", "royal", "national",
    "general", "generale", "premier", "first", "new", "nouveau", "nouvelle", "saint", "sainte", "mont",
    "montreal", "laval", "ville", "rive", "maison", "home", "boutique", "marche", "depanneur", "pharmacie",
}


# a town hall, not a business: "Township of Armstrong", "Municipalité de ..."
GOVERNMENT_PAGE_RE = re.compile(
    r"\b(?:township of|municipalit[ée] (?:de|d'|du)|ville de|city of|town of|county of|canton de|"
    r"village de|paroisse de|mrc (?:de|d'|du)|conseil municipal|h[ôo]tel de ville|city hall)\b",
    re.IGNORECASE,
)
SUSPICIOUS_PAGE_RE = re.compile(r"suspected phishing|phishing warning|deceptive site ahead|site dangereux", re.IGNORECASE)
MARKETPLACE_HOSTS = (
    "etsy.com", "amazon.ca", "amazon.com", "ebay.ca", "ebay.com", "walmart.ca", "aliexpress.com",
    "alibaba.com", "kijiji.ca", "facebook.com", "shopify.com", "wayfair.ca", "wayfair.com",
)


def page_anchors_company(page_text: str, phone: Optional[str], postal: Optional[str],
                         address: Optional[str], city: Optional[str], city_counts: bool = True) -> Optional[bool]:
    """Does the page show something only this company has (its phone, postal code, street or city)?
    None when the file gives nothing to compare with."""
    digits = re.sub(r"\D", "", page_text or "")
    low = deaccent(page_text or "")
    compact = re.sub(r"\s+", "", low)
    checked = False
    p = re.sub(r"\D", "", phone or "")[-10:]
    if len(p) == 10:
        checked = True
        if p in digits or p[3:] in digits:
            return True
    pc = re.sub(r"\s+", "", (postal or "").lower())
    if re.fullmatch(r"[a-z]\d[a-z]\d[a-z]\d", pc):
        checked = True
        if pc in compact:
            return True
    m = re.match(r"\s*(\d{1,6})\D+([a-z].{3,})", deaccent(address or ""))
    if m:
        checked = True
        street_words = [w for w in re.split(r"[^a-z]+", m.group(2)) if len(w) >= 4
                        and w not in ("rue", "boul", "boulevard", "avenue", "chemin", "route", "suite", "bureau")]
        if street_words and re.search(r"\b" + m.group(1) + r"\b", low) and street_words[0] in low:
            return True
    if checked and not city_counts:
        return False  # a big city name alone proves little for a 3-letter guess
    for w in re.split(r"[^a-z]+", deaccent(city or "")):
        if len(w) >= 4 and w not in ("saint", "sainte", "quebec"):
            checked = True
            if word_in(w, low):
                return True
    return False if checked else None


def domain_candidates(names: List[str], limit: int = 45) -> List[str]:
    """Domain guesses for every known name (pcl.com, pclconstruction.ca, obox.group...)."""
    out: List[str] = []
    for name in names:
        clean = deaccent(LEGAL_SUFFIX_RE.sub(" ", name or "")).strip(" .,-")
        if not clean or re.match(r"^\d{4}[ -]?\d{4}", clean):
            continue  # numbered company: nothing to guess from
        compact = re.sub(r"\s+", "", clean).strip(".-")
        given = re.fullmatch(r"([a-z0-9][a-z0-9-]{1,40})\.([a-z]{2,12})", compact)
        short: List[str] = []
        if given:  # the name itself is a web address (OBOX.STUDIO)
            out.append(compact)
            short.append(given.group(1))
        toks = [t for t in re.split(r"[^a-z0-9]+", clean) if t and t not in NAME_FILLER and not t.isdigit()]
        distinct = [t for t in toks if t not in GENERIC_BUSINESS_WORDS and t not in NAME_STOPWORDS
                    and t not in GUESS_SKIP_WORDS and len(t) >= 3]
        generic = [t for t in toks if t in GENERIC_BUSINESS_WORDS]
        bases: List[str] = []
        if toks:
            bases += ["".join(toks), "-".join(toks)]
            # "MGB Métaux Ouvrés" -> metauxouvres.ca: the name without its leading initials
            rest = list(toks)
            while WORKER_EXTRAS and len(rest) >= 2 and len(rest[0]) <= 3:
                rest = rest[1:]
            if WORKER_EXTRAS and len(rest) >= 2 and rest != toks:
                bases += ["".join(rest), "-".join(rest)]
        if distinct:
            bases += ["".join(distinct), "-".join(distinct)]
            short += distinct[:2]
            for g in generic[:2]:
                bases += [distinct[0] + g, g + distinct[0], f"{distinct[0]}-{g}"]
        if len(toks) >= 3:
            bases.append("".join(t[0] for t in toks))
        bases += short
        for b in dict.fromkeys(bases):
            if 3 <= len(b) <= 30 and b not in GENERIC_BUSINESS_WORDS:
                out += [b + ".ca", b + ".com", b + ".qc.ca"]
        for b in dict.fromkeys(short):
            if 3 <= len(b) <= 20:
                out += [b + t for t in GUESS_RARE_TLDS]
    return list(dict.fromkeys(out))[:limit]


PERSON_TITLE_RE = re.compile(r"^(?:dr|dre|docteur|docteure|me|ma[iî]tre)\.?\s+", re.IGNORECASE)


def person_from_company(name: str) -> Optional[str]:
    """'DR JEAN EL-FATA INC.' -> 'Jean El-Fata' (usually works under a clinic name)."""
    clean = LEGAL_SUFFIX_RE.sub(" ", name or "").strip(" .,-")
    had_title = bool(PERSON_TITLE_RE.match(clean))
    clean = PERSON_TITLE_RE.sub("", clean).strip(" .,-")
    words = clean.split()
    if not 2 <= len(words) <= 4:
        return None
    low = [deaccent(w) for w in words]
    if any(not re.fullmatch(r"[a-z'\-]+", w) for w in low):
        return None
    if any(w in GENERIC_BUSINESS_WORDS or w in NAME_STOPWORDS for w in low):
        return None
    if not had_title and low[0] not in COMMON_FIRST_NAMES:
        return None
    return " ".join(w.title() if w.isupper() else w for w in words)


def person_for_mailbox(people: List[Dict[str, Any]], email: str) -> Optional[Dict[str, Any]]:
    """jdalton@ belongs to the Jacques Dalton found on the site."""
    local = deaccent(email.split("@", 1)[0])
    for p in people:
        if p.get("email"):
            continue
        parts = [w for w in re.split(r"[^a-z]+", deaccent(p.get("name") or "")) if w]
        if len(parts) < 2 or len(parts[0]) < 2:
            continue
        first, last = parts[0], parts[-1]
        if local in (f"{first[0]}{last}", f"{first}.{last}", f"{first}{last}", f"{first}_{last}",
                     f"{first}-{last}", f"{first[0]}.{last}", f"{first}.{last[0]}", f"{first}{last[0]}"):
            return p
    return None


def person_mentioned(text: str, person: str) -> bool:
    low = deaccent(text or "")
    parts = [p for p in re.split(r"[^a-z]+", deaccent(person)) if len(p) >= 3]
    return bool(parts) and all(p in low for p in parts)


async def opencorporates_lookup(neq: Optional[str]) -> Dict[str, Any]:
    """OpenCorporates page for the NEQ: other names, address, status."""
    neq = re.sub(r"\D", "", neq or "")
    if len(neq) != 10:
        return {}
    url = f"https://opencorporates.com/companies/ca_qc/{neq}"
    r = await fetch_text(url, allow_browser=False)
    html = r.get("html") or ""
    if not html or is_block_page(html):
        return {}
    soup = BeautifulSoup(html, "html.parser")
    fields: Dict[str, Any] = {}
    for dt in soup.select("dl.attributes dt"):
        dd = dt.find_next_sibling("dd")
        if dd is not None:
            fields[dt.get_text(" ", strip=True).lower()] = dd
    names: List[str] = []
    for key in ("alternative names", "previous names"):
        dd = fields.get(key)
        if dd is None:
            continue
        items = [li.get_text(" ", strip=True) for li in dd.select("li")] or [dd.get_text(" | ", strip=True)]
        for item in items:
            found = re.findall(r"([^()|]+?)\s*\([^)]*\)", item) or item.split("|")
            for nm in found:
                nm = nm.strip(" ,;|")
                if len(nm) >= 3 and not re.match(r"^\d{4}[ -]?\d{4}|^\d{6,}", nm) and nm not in names:
                    names.append(nm)
    address = fields["registered address"].get_text(" ", strip=True) if "registered address" in fields else None
    status = fields["status"].get_text(" ", strip=True) if "status" in fields else None
    return {"url": url, "html": html, "names": names[:8], "address": address, "status": status}


async def sitemap_priority_urls(base: str, domain: str, wanted) -> List[str]:
    """Contact / team / about pages from sitemap.xml."""
    root = base.rstrip("/")
    queue = [root + "/sitemap.xml", root + "/sitemap_index.xml", root + "/wp-sitemap.xml"]
    robots = await fetch_text(root + "/robots.txt", allow_browser=False)
    for sm_url in re.findall(r"(?im)^\s*sitemap:\s*(\S+)", robots.get("html") or ""):
        if sm_url not in queue:
            queue.insert(0, sm_url)
    seen: Set[str] = set()
    found: List[str] = []
    while queue and len(seen) < 6:
        sm = queue.pop(0)
        if sm in seen:
            continue
        seen.add(sm)
        r = await fetch_text(sm, allow_browser=False)
        xml = r.get("html") or ""
        if "<loc>" not in xml:
            continue
        for loc in re.findall(r"<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)", xml)[:3000]:
            loc = loc.replace("&amp;", "&")
            if urlparse(loc).netloc.lower().replace("www.", "") != domain:
                continue
            if loc.lower().endswith(".xml"):
                if len(queue) < 6 and any(k in loc.lower() for k in ("page", "post", "sitemap")):
                    queue.append(loc)
            elif wanted(loc) and loc not in found:
                found.append(loc)
    strong = ("contact", "joindre", "equipe", "team", "direction", "propos", "about", "staff", "conseil")
    found.sort(key=lambda u: 0 if any(k in u.lower() for k in strong) else 1)
    return found[:12]


# ---------------------------------------------------------------- /osint Endpoint
class OsintIn(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    company: str = Field("", alias="company_name")
    company_name: Optional[str] = None
    neq: Optional[str] = None
    city: Optional[str] = None
    province: Optional[str] = "Quebec"
    country: Optional[str] = "Canada"
    domain: Optional[str] = None
    address: Optional[str] = None
    postal_code: Optional[str] = None
    extra_sites: List[str] = []
    sites: List[str] = []
    max_pages: int = 15
    activity: Optional[str] = None
    trade_names: List[str] = []
    generate_patterns: Optional[bool] = None  # web app sends False: never guess first.last@ emails
    contact_name: Optional[str] = None  # person named in the uploaded file (iCRIQ: the president)
    contact_title: Optional[str] = None
    contact_phone: Optional[str] = None  # phone from the uploaded file
    time_budget_s: Optional[float] = None  # web app: time left for this company (minus its own checks)
    sources: Dict[str, bool] = {}  # facebook / instagram / linkedin / registry / directories / domain_guess / deep_crawl


@app.post("/osint")
async def osint(body: OsintIn, x_worker_secret: Optional[str] = Header(None)):
    verify_auth(x_worker_secret)
    cname = body.company or body.company_name or "Unknown Company"
    print(f"\n{'='*70}", flush=True)
    print(f"[OSINT] Starting full reconnaissance for: '{cname}'", flush=True)
    if body.neq:
        print(f"   NEQ: {body.neq} | City: {body.city or 'N/A'} | Province: {body.province or 'Quebec'}", flush=True)
    t0 = time.time()

    state_box: Dict[str, Any] = {
        "ok": False,
        "domain": body.domain,
        "address": body.address,
        "emails": [],
        "phones": [],
        "people": [],
        "socials": {},
        "log": [],
        "trail": [],
        "raw_execution_sources": [],
        "cross_check": {},
    }

    # start Chromium if needed
    try:
        if not app.state.browser or not app.state.browser.is_connected():
            print(f"   Initializing browser...", flush=True)
            await ensure_browser(app)
    except Exception as e:
        state_box["log"].append(f"Browser initialization warning: {e}")
        print(f"   Browser init: {e}", flush=True)

    search_stats: Dict[str, Dict[str, int]] = {}
    _search_stats.set(search_stats)

    def add_search_summary(result: Dict[str, Any]) -> None:
        line = search_summary(search_stats) if WORKER_EXTRAS else None
        if line and isinstance(result, dict):
            result["search_summary"] = line
            for key in ("log", "trail"):
                if isinstance(result.get(key), list) and line not in result[key]:
                    result[key].append(line)
            print(f"   [SEARCH] {line}", flush=True)

    time_limit = OSINT_TIMEOUT
    if WORKER_EXTRAS and body.time_budget_s:
        # the web app's own deadline for this company is shorter: return in time with what was found
        time_limit = max(30, min(OSINT_TIMEOUT, int(body.time_budget_s - (time.time() - t0))))
    try:
        res = await asyncio.wait_for(_osint_impl(body, state_box), timeout=time_limit)
        add_search_summary(res)
        dur = round(time.time() - t0, 1)
        dom = res.get("domain") or "None"
        num_emails = len(res.get("emails", []))
        num_people = len(res.get("people", []))
        num_phones = len(res.get("phones", []))
        print(f"[OSINT] Completed for '{cname}' in {dur}s:", flush=True)
        print(f"   Domain: {dom}", flush=True)
        print(f"   Executives: {num_people} found", flush=True)
        for p in res.get("people", [])[:4]:
            print(f"      * {p.get('name')} ({p.get('title')}) -> {p.get('email') or 'no email'}", flush=True)
        print(f"   Emails: {num_emails} found -> {', '.join(res.get('emails', [])[:3])}", flush=True)
        print(f"   Phones: {num_phones} found -> {', '.join(res.get('phones', [])[:2])}", flush=True)
        print(f"{'='*70}\n", flush=True)
        return res
    except asyncio.TimeoutError:
        app.state.stats["failed"] = app.state.stats.get("failed", 0) + 1
        found = bool(state_box["emails"] or state_box["phones"] or state_box["people"] or state_box["domain"])
        print(f"⏱[OSINT] Timeout after {time_limit}s for: '{cname}' -> returning partial discoveries (found={found})\n{'='*70}\n", flush=True)
        state_box["ok"] = found
        state_box["partial"] = True
        state_box["error"] = f"company deadline exceeded ({time_limit}s)"
        state_box["log"].append("company deadline reached; partial results preserved")
        state_box["trail"] = state_box["log"][-30:]
        add_search_summary(state_box)
        state_box["elapsed_s"] = round(time.time() - t0, 1)
        return state_box
    except Exception as e:
        app.state.stats["failed"] = app.state.stats.get("failed", 0) + 1
        print(f"[OSINT] Internal error for '{cname}': {e}\n{'='*70}\n", flush=True)
        import traceback
        traceback.print_exc()
        found = bool(state_box["emails"] or state_box["phones"] or state_box["people"] or state_box["domain"])
        state_box["ok"] = found
        state_box["error"] = str(e)
        state_box["log"].append(f"worker internal error: {e}")
        state_box["trail"] = state_box["log"][-30:]
        add_search_summary(state_box)
        state_box["elapsed_s"] = round(time.time() - t0, 1)
        return state_box


async def _osint_impl(body: OsintIn, state_box: Optional[Dict[str, Any]] = None):
    company_name = (body.company or body.company_name or "").strip()
    if not company_name:
        return {"ok": False, "error": "company name missing", "emails": [], "phones": [],
                "people": [], "socials": {}, "log": ["no company name supplied"]}

    targets = list(dict.fromkeys([*(body.extra_sites or []), *(body.sites or [])]))
    log: List[str] = []
    emails: List[str] = []
    phones: List[str] = []
    people: List[Dict[str, str]] = []
    socials: Dict[str, str] = {}
    address: Optional[str] = body.address
    domain = body.domain
    input_activity = (body.activity or "").strip()
    input_trade_names = [t.strip() for t in (body.trade_names or []) if t.strip()]
    browser_budget = MAX_OSINT_BROWSER_FALLBACKS
    own_site_retry = 1           # extra browser retry kept for the company's own website
    browser_used_on: List[str] = []
    # host -> "slow" after a 429 that cleared on a slower retry, "stop" when it did not
    rate_limited_hosts: Dict[str, str] = {}
    # text of the company's own pages: a name read from a mailbox (jdalton@ -> J. Dalton)
    # is kept only when that surname is written on these pages
    site_text_parts: List[str] = []
    raw_execution_sources: List[Dict[str, Any]] = []
    domain_source = "input" if domain else ""
    sources = {k: bool(v) for k, v in (body.sources or {}).items()}

    def src_on(name: str) -> bool:
        return not WORKER_EXTRAS or sources.get(name, True)

    if WORKER_EXTRAS:
        _serper_on.set(src_on("serper"))
        if APIFY_ROTATE and ACTIVE_PROXY and not PROXY_URL:
            new_proxy_session()  # this company gets its own proxy IP

    _company_page_check = globals()["trusted_company_page"]

    def trusted_company_page(text, url, company, neq, dom=None):
        if _company_page_check(text, url, company, neq, dom):
            return True
        return WORKER_EXTRAS and any(
            _company_page_check(text, url, n, neq, dom) for n in input_trade_names[:8] if n)

    def sync_state():
        if state_box is not None:
            state_box["domain"] = domain
            state_box["address"] = address
            state_box["emails"] = clean_emails(emails)
            state_box["phones"] = list(dict.fromkeys(phones))
            state_box["people"] = people
            state_box["socials"] = socials
            state_box["log"] = log
            state_box["trail"] = log[-30:]
            state_box["raw_execution_sources"] = raw_execution_sources[:20]

    async def osint_fetch(url: str, wait_ms: int = 900) -> Dict[str, str]:
        nonlocal browser_budget
        req_host = urlparse(url).netloc.lower().replace("www.", "")
        if WORKER_EXTRAS:
            if is_facebook_host(req_host):
                paused = facebook_paused()
                if paused:
                    log.append(f"PAGE SKIPPED {url} -> {paused}")
                    return {"html": "", "url": url, "ok": False, "status": 0, "hurdle": paused}
            pace = rate_limited_hosts.get(req_host)
            if pace == "stop":
                why = "the site kept answering 'too many requests' (429); its other pages are skipped for this company"
                log.append(f"PAGE SKIPPED {url} -> {why}")
                return {"html": "", "url": url, "ok": False, "status": 429, "hurdle": why}
            if pace == "slow":
                await asyncio.sleep(2.0)  # one page every ~2 s on a site that asked to slow down
        direct = await fetch_text(url, wait_ms=wait_ms, allow_browser=False)
        if WORKER_EXTRAS and is_facebook_host(req_host) and not direct.get("html"):
            if note_facebook_answer(direct.get("hurdle")):
                log.append("Facebook answered 'bad request' to 3 pages in a row: its pages are skipped for 30 min")
        elif WORKER_EXTRAS and is_facebook_host(req_host):
            note_facebook_answer(None)
        def rate_limited(d: Dict[str, Any]) -> bool:
            return not d.get("html") and (d.get("status") == 429 or "(429)" in (d.get("hurdle") or ""))

        if WORKER_EXTRAS and rate_limited(direct):
            if rate_limited_hosts.get(req_host) is None:
                rate_limited_hosts[req_host] = "slow"
                log.append(f"{req_host} answered 'too many requests' (429): waiting 5 s, then reading its pages more slowly")
                await asyncio.sleep(5.0)
                direct = await fetch_text(url, wait_ms=wait_ms, allow_browser=False)
            if rate_limited(direct):
                rate_limited_hosts[req_host] = "stop"
                log.append(f"PAGE FAILED {url} -> too many requests - rate limited (429) again after waiting; "
                           f"not retried in the browser, and the rest of {req_host} is skipped for this company")
                return direct
        if WORKER_EXTRAS and is_block_page(direct.get("html", "")):
            direct = {**direct, "html": "", "ok": False, "blocked": True,
                      "hurdle": page_hurdle(0, direct.get("html", "")) or "blocked by firewall"}
        if WORKER_EXTRAS and direct.get("html"):
            kind = captcha_kind(direct["html"])
            if kind:
                direct = {**direct, "html": "", "ok": False, "blocked": True, "hurdle": f"CAPTCHA detected ({kind})"}
        if direct["html"]:
            return direct
        first = direct.get("hurdle") or "no usable answer"
        nonlocal own_site_retry
        host = urlparse(url).netloc.lower().replace("www.", "")
        if WORKER_EXTRAS:
            # Do not spend a browser retry where the browser cannot do better.
            why_not = browser_cannot_help(host, first)
            if why_not:
                log.append(f"PAGE FAILED {url} -> {first}; not retried in the browser ({why_not})")
                return direct
        if browser_budget <= 0:
            own_site = bool(domain) and (host == domain or host.endswith("." + str(domain)))
            if WORKER_EXTRAS and own_site and own_site_retry > 0:
                own_site_retry -= 1  # one retry is always kept for the company's own website
                log.append(f"Page not readable directly ({first}) - retrying in the browser "
                           f"(retry kept for the company's own site): {url}")
            else:
                if WORKER_EXTRAS:
                    log.append(f"PAGE FAILED {url} -> {first}; not retried in the browser (the "
                               f"{MAX_OSINT_BROWSER_FALLBACKS} browser retries per company were already used on "
                               f"{', '.join(browser_used_on) or 'other pages'}; MAX_OSINT_BROWSER_FALLBACKS in .env "
                               f"allows up to 6, each costs a few seconds)")
                return direct
        else:
            browser_budget -= 1
            if WORKER_EXTRAS:
                log.append(f"Page not readable directly ({first}) - retrying in the browser: {url}")
        browser_used_on.append(host)
        rendered = await fetch_text(url, wait_ms=wait_ms, allow_browser=True)
        if WORKER_EXTRAS and is_block_page(rendered.get("html", "")):
            why = page_hurdle(0, rendered.get("html", "")) or "blocked by firewall"
            remember_browser_refusal(host, why)
            if why.startswith("CAPTCHA"):
                log.append(f"{why} on {url} - captcha not solved, page skipped, moving on")
            else:
                log.append(f"Blocked by the site's firewall (page ignored): {url} -> {why}")
            return {**rendered, "html": "", "ok": False, "blocked": True, "hurdle": why}
        if WORKER_EXTRAS:
            kind = captcha_kind(rendered.get("html", ""))
            if kind:
                remember_browser_refusal(host, f"CAPTCHA ({kind})")
                log.append(f"CAPTCHA detected ({kind}) on {url} - captcha not solved, page skipped, moving on")
                return {**rendered, "html": "", "ok": False, "blocked": True, "hurdle": f"CAPTCHA detected ({kind})"}
            if not rendered.get("html"):
                remember_browser_refusal(host, rendered.get("hurdle") or "no usable answer")
                log.append(f"PAGE FAILED {url} -> direct: {first}; browser: "
                           f"{rendered.get('hurdle') or 'no usable answer'}")
            elif not rendered.get("ok"):
                log.append(f"Page opened in the browser with problems ({rendered.get('hurdle') or 'status ' + str(rendered.get('status'))}): {url}")
        return rendered

    def add_raw_source(url: str, html: str, extraction_points: List[str], selector: str = ""):
        source_info = {
            "url": url,
            "selector": selector or "general",
            "extraction_points": extraction_points[:5],
            "html_preview": html[:2000] if html else "",
        }
        raw_execution_sources.append(source_info)
        log.append(f"[RAW] Source: {url} - Extraction points: {', '.join(extraction_points[:3])}")

    clean_name = LEGAL_SUFFIX_RE.sub("", company_name).strip()
    search_name = input_trade_names[0] if input_trade_names else clean_name
    city_str = body.city or ""
    q_base = f'"{search_name}" {city_str} {body.province or ""} {body.country or ""}'.strip()

    # Google Maps: address, phone, website
    maps_query = f"{search_name} {city_str} {body.province or 'Quebec'}".strip()
    maps_result: Optional[Dict[str, Any]] = None
    try:
        print(f"   [MAPS] Reconnaissance: '{maps_query}'...", flush=True)
        maps_result = await serper_places(maps_query)  # None unless Serper is set up and ticked
        if maps_result:
            for cand in maps_result.get("candidates") or [maps_result]:
                if maps_listing_is_company(company_name, input_trade_names, cand.get("title"),
                                           cand.get("address"), body.postal_code, cand.get("website"),
                                           city_str, body.domain)[0]:
                    maps_result = cand
                    break
            log.append(f"Google Maps (through Serper): '{maps_result.get('title')}'")
        else:
            maps_result = await _search_google_maps_impl(maps_query)
        if WORKER_EXTRAS and maps_result and (maps_result.get("address") or maps_result.get("phone")
                                             or maps_result.get("website")):
            same, why = maps_listing_is_company(company_name, input_trade_names, maps_result.get("title"),
                                                maps_result.get("address"), body.postal_code,
                                                maps_result.get("website"), city_str, body.domain)
            if same and why:
                log.append(f"Google Maps: {why}")
            if not same:
                log.append(f"Google Maps listing rejected: {why} - its address, phone and website were not used")
                print(f"      Maps listing rejected: {why}", flush=True)
                maps_result = {**maps_result, "address": None, "phone": None, "website": None, "rejected": True}
        if WORKER_EXTRAS and maps_result:
            m_kind = captcha_kind(maps_result.get("html") or "")
            if m_kind:
                log.append(f"Google Maps: CAPTCHA detected ({m_kind}) - captcha not solved, Maps skipped for this company")
            elif maps_result.get("error"):
                log.append(f"Google Maps FAILED: {error_reason(maps_result['error'])}")
            elif not (maps_result.get("address") or maps_result.get("phone") or maps_result.get("website")
                      or maps_result.get("rejected")):
                log.append("Google Maps: no business listing found for this name and city")
        if maps_result:
            maps_addr = maps_result.get("address")
            maps_phone = maps_result.get("phone")
            maps_web = maps_result.get("website")
            if WORKER_EXTRAS and maps_web and _google_wrapped(maps_web):
                maps_web = await unwrap_google_link(maps_web)

            if maps_addr and not address:
                address = maps_addr
                log.append(f"Google Maps: Verified civic address -> {address}")
                print(f"      Civic address: {address}", flush=True)

            if maps_phone:
                vp = extract_valid_phones(maps_phone)
                parsed_phone = vp[0] if vp else None
                if parsed_phone and parsed_phone not in phones:
                    phones.insert(0, parsed_phone)
                    log.append(f"Google Maps: Verified local phone -> {parsed_phone}")
                    print(f"      Business phone: {parsed_phone}", flush=True)

            if maps_web and not domain:
                maps_host = urlparse(maps_web).netloc.lower().replace("www.", "")
                if (maps_host and WORKER_EXTRAS
                        and not maps_place_matches(company_name, input_trade_names, maps_result.get("title"), maps_host)):
                    log.append(f"Google Maps place '{maps_result.get('title')}' is not this company: "
                               f"its website {maps_host} was not used")
                    maps_host = ""
                if maps_host and not is_directory_host(maps_host) and not any(b in maps_host for b in BAD_HOSTS):
                    domain = maps_host
                    domain_source = "maps"
                    log.append(f"Google Maps: Discovered official domain -> {domain}")
                    print(f"      Discovered domain from Google Maps: {domain}", flush=True)

            if maps_result.get("html"):
                add_raw_source(
                    f"https://www.google.com/maps/search/{quote_plus(maps_query)}/",
                    maps_result["html"][:2000],
                    ["google_maps_place", "verified_address", "verified_phone"] if maps_addr or maps_phone else ["google_maps_query"],
                    "google_maps"
                )
                socials["maps.google.com"] = f"https://www.google.com/maps/search/{quote_plus(maps_query)}/"
            sync_state()
    except Exception as e:
        log.append(f"Google Maps recon pass: {error_reason(e) if WORKER_EXTRAS else e}")
        sync_state()

    person_name: Optional[str] = None
    if WORKER_EXTRAS:
        if src_on("registry") and body.neq:
            try:
                oc = await opencorporates_lookup(body.neq)
            except Exception as e:
                oc = {}
                log.append(f"OpenCorporates lookup failed: {e}")
            known = {n.lower() for n in [clean_name, company_name, *input_trade_names]}
            other_names = [n for n in oc.get("names", []) if n.lower() not in known]
            if other_names:
                input_trade_names.extend(other_names)
                log.append(f"OpenCorporates (NEQ {body.neq}): also known as {'; '.join(other_names)}")
            if oc.get("address") and not address:
                address = oc["address"]
            if oc.get("html"):
                add_raw_source(oc["url"], oc["html"], ["registry_record", "trade_names", "previous_names"],
                               "opencorporates")
        person_name = person_from_company(company_name)
        if person_name:
            log.append(f"Company is named after a person ({person_name}): also looking for the clinic/office where this person works")

    # domain guesses
    if WORKER_EXTRAS and not domain and clean_name and src_on("domain_guess"):
        candidates = domain_candidates([clean_name, *input_trade_names])
        resolved = await asyncio.gather(*(asyncio.to_thread(dns_resolves, c) for c in candidates))
        live = [c for c, ok in zip(candidates, resolved) if ok and not is_directory_host(c)]
        if live:
            log.append(f"Guessed domains that exist: {', '.join(live[:8])}")
        name_words = name_tokens(clean_name, *input_trade_names)
        for g_dom in live[:8]:
            cand = await fetch_text(f"https://{g_dom}", allow_browser=False)
            if not cand.get("html"):
                cand = await fetch_text(f"http://{g_dom}", allow_browser=False)
            if not cand.get("html"):
                cand = await osint_fetch(f"https://{g_dom}", wait_ms=1200)  # sites built only in JavaScript
            g_html = cand.get("html") or ""
            if not g_html or is_block_page(g_html) or PARKED_RE.search(g_html[:20000]):
                why = ("parked / for-sale domain" if g_html and PARKED_RE.search(g_html[:20000])
                       else page_hurdle(0, g_html) if g_html else cand.get("hurdle") or "could not be opened")
                log.append(f"Guessed domain {g_dom} skipped: {why}")
                continue
            g_txt = clean_html_to_markdown(g_html)
            g_low = deaccent(g_txt)
            host_words = [w for w in name_words if w in g_dom.split(".")[0] and w not in GUESS_SKIP_WORDS]
            if not any(word_in(w, g_low) for w in (host_words or name_words)):
                log.append(f"Guessed domain {g_dom} skipped: the company name is not on the page")
                continue
            g_label = g_dom.split(".")[0].replace("-", "")
            # rose.ca for "Rose Cafe", erabliere.ca for "Erabliere Dupont": one common word is not enough,
            # the page has to name the company with another of its words too
            in_label = {w for w in name_words if w in g_label}
            others = name_words - in_label
            if len(in_label) == 1 and others and not any(word_in(w, g_low) for w in others):
                log.append(f"Guessed domain {g_dom} skipped: only the word '{next(iter(in_label))}' matches, "
                           f"nothing else of the name on the page")
                continue
            landed_chk = urlparse(cand.get("url") or "").netloc.lower().replace("www.", "")
            if landed_chk and landed_chk != g_dom and not landed_chk.endswith("." + g_dom):
                landed_label = landed_chk.split(".")[0].replace("-", "")
                if landed_label != g_label and not any(w in landed_label for w in name_words if len(w) >= 4):
                    log.append(f"Guessed domain {g_dom} skipped: it sends you to {landed_chk}, another business")
                    continue
            strong_name = g_label in name_words or any(
                g_label == "".join(w for w in re.split(r"[^a-z0-9]+", deaccent(LEGAL_SUFFIX_RE.sub(" ", n)))
                                   if w and w not in NAME_FILLER)
                for n in [clean_name, *input_trade_names])
            looks_foreign = bool(FOREIGN_LOCATION_RE.search(g_txt) and not CANADA_RE.search(g_txt))                 or foreign_site_reason(g_dom, g_txt) is not None
            if not locality_ok(g_txt, city_str):
                # exact name + same activity is enough (obox.group)
                if not (strong_name and not looks_foreign and input_activity
                        and activity_matches(g_txt, input_activity)):
                    log.append(f"Guessed domain {g_dom} skipped: nothing in Quebec or {city_str or 'the city'}")
                    continue
            landed = urlparse(cand.get("url") or "").netloc.lower().replace("www.", "")
            company_words = deaccent(" ".join([company_name, *input_trade_names]))
            title_m = re.search(r"<title[^>]*>(.*?)</title>", g_html[:20000], re.IGNORECASE | re.DOTALL)
            title_raw = (title_m.group(1) if title_m else "").strip()
            # the title, not the text: contractors list "Hotel de ville de ..." among their projects
            if GOVERNMENT_PAGE_RE.search(title_raw) and not GOVERNMENT_PAGE_RE.search(company_words):
                log.append(f"Guessed domain {g_dom} skipped: it is a town / municipal site ({title_raw[:60]})")
                continue
            if SUSPICIOUS_PAGE_RE.search(g_html[:20000]):
                log.append(f"Guessed domain {g_dom} skipped: the browser flags it as phishing")
                continue
            if landed and any(landed == m or landed.endswith("." + m) for m in MARKETPLACE_HOSTS):
                log.append(f"Guessed domain {g_dom} skipped: it opens a marketplace ({landed})")
                continue
            title_txt = deaccent(title_raw)
            if title_txt in (g_dom, "www." + g_dom, g_label) and not mx_ok(g_dom):
                log.append(f"Guessed domain {g_dom} skipped: placeholder page and no mail server")
                continue
            # initials (cvf.ca) or one word of a longer name: the page has to show the company's
            # own phone, postal code, street or city from the file
            weak_guess = not in_label or (len(in_label) == 1 and bool(others) and not strong_name)
            if weak_guess:
                anchored = page_anchors_company(g_txt, body.contact_phone, body.postal_code,
                                                body.address or address, city_str, city_counts=bool(in_label))
                if anchored is False:
                    log.append(f"Guessed domain {g_dom} skipped: no phone, postal code, street or city "
                               f"of the company on it")
                    continue
            domain = landed if landed and not is_directory_host(landed) else g_dom
            domain_source = "dns"
            log.append(f"Domain found by guessing: {domain}")
            add_raw_source(f"https://{g_dom}", g_html, ["domain_guess", "company_mention"], "guessed domain")
            sync_state()
            break

    # old domain guessing (WORKER_EXTRAS=0)
    if not domain and clean_name and not WORKER_EXTRAS:
        guessed = guess_domains(clean_name)
        for g_dom in guessed:
            if dns_resolves(g_dom) and not is_directory_host(g_dom) and name_matches_host(company_name, input_trade_names, g_dom):
                cand = await osint_fetch(f"https://{g_dom}", wait_ms=400)
                if cand.get("html"):
                    c_txt = clean_html_to_markdown(cand["html"])
                    distinctive_words = [w for w in clean_name.lower().split() if len(w) >= 4 and w not in GENERIC_BUSINESS_WORDS]
                    matches = any(w in c_txt.lower() for w in distinctive_words) if distinctive_words else (clean_name.lower() in c_txt.lower())
                    if matches and WORKER_EXTRAS and not locality_ok(c_txt, city_str):
                        log.append(f"DNS guess {g_dom} skipped: the site shows nothing in Quebec or {city_str or 'the city'}")
                        matches = False
                    if matches:
                        domain = g_dom
                        domain_source = "dns"
                        log.append(f"DNS Domain Guessing: Discovered verified domain -> {domain}")
                        print(f"      Discovered domain via DNS: {domain}", flush=True)
                        sync_state()
                        break

    # Apify actor: the searches this company will need, sent together in one run that
    # works in the background (one actor start is about a minute; ten would not fit).
    if WORKER_EXTRAS and APIFY_SEARCH == "actor":
        pre: List[str] = []
        if not domain:
            site_qs = [
                f"{search_name} {city_str} Quebec site officiel",
                f'"{search_name}" {city_str} contact courriel',
                f"{search_name} Quebec official website",
            ]
            if input_trade_names and input_trade_names[0] != clean_name:
                site_qs.insert(0, f"{input_trade_names[0]} {city_str} Quebec site officiel")
            for alt in input_trade_names[1:4]:
                site_qs.append(f"{alt} {city_str} Quebec")
            if person_name:
                job = (input_activity or "").split(",")[0].strip().lower()
                site_qs.insert(0, f'"{person_name}" {job} {city_str}'.strip())
            pre += site_qs[:3]  # each search is paid: the three that find most sites
            if src_on("registry"):
                pre.append(f'"{body.neq}"' if body.neq else f"{clean_name} Quebec registre entreprises")
            if body.address or address:
                pre.append(f'"{body.address or address}" {city_str} Quebec contact courriel')
            if src_on("directories"):
                pre.append(f"{search_name} {city_str} pages jaunes 411")
        if src_on("facebook"):
            pre.append(f'site:facebook.com "{search_name}" {city_str}')
        if src_on("instagram"):
            pre.append(f'site:instagram.com "{search_name}" {city_str}')
        if src_on("linkedin"):
            pre.append(f'site:linkedin.com/in "{search_name}" (president OR propriétaire OR directeur OR owner OR ceo OR fondat)')
        sent = apify_prefetch(pre)
        if sent:
            log.append(f"Apify: {sent} Google searches sent together to the actor ({APIFY_SEARCH_ACTOR})")

    # search for the website
    if not domain:
        log.append(f"Searching official domain for '{search_name}'")
        print(f"   [SEARCH] Searching official domain for '{search_name}'...", flush=True)
        search_queries = [
            f"{search_name} {city_str} Quebec site officiel",
            f'"{search_name}" {city_str} contact courriel',
            f"{search_name} Quebec official website",
        ]
        if input_trade_names and input_trade_names[0] != clean_name:
            search_queries.insert(0, f"{input_trade_names[0]} {city_str} Quebec site officiel")
        if WORKER_EXTRAS:
            for alt in input_trade_names[1:4]:
                search_queries.append(f"{alt} {city_str} Quebec")
            if person_name:
                job = (input_activity or "").split(",")[0].strip().lower()
                search_queries.insert(0, f'"{person_name}" {job} {city_str}'.strip())

        urls = []
        for sq_i, sq in enumerate(search_queries):
            found_now = await search(
                sq,
                lambda h: not any(s in h for s in (*BAD_HOSTS, "facebook.com", "linkedin.com", "yellowpages.ca")),
                allow_browser=True,
            )
            if not WORKER_EXTRAS:
                urls = found_now
                if urls:
                    break
                continue
            urls += [u for u in found_now if u not in urls]
            if len(urls) >= 6 or sq_i >= 3:
                break

        for u in urls[: 8 if WORKER_EXTRAS else 6]:
            host = urlparse(u).netloc.lower().replace("www.", "")
            candidate_page = await osint_fetch(u, wait_ms=500)
            candidate_html = unmask_cloudflare_emails(candidate_page["html"])
            candidate_text = clean_html_to_markdown(candidate_html)

            if input_activity and not activity_matches(candidate_text, input_activity):
                log.append(f"Domain candidate {host} skipped: does not match economic activity '{input_activity}'")
                continue

            # directory page: follow its link to the company site
            if is_directory_host(host):
                if not mentions_company(candidate_text, company_tokens(company_name), body.neq, None):
                    log.append(f"Directory candidate {host} skipped: page does not mention company '{company_name}'")
                    continue
                log.append(f"Directory detected: {host} — extracting outbound company links")
                emails += clean_emails(EMAIL_RE.findall(candidate_html))
                phones += extract_valid_phones(candidate_text)
                people += extract_people_from_markdown(candidate_text)
                add_raw_source(u, candidate_html,
                    ["directory_listing", "outbound_links", "contact_extraction"],
                    f"directory:{host}")

                outbound = extract_outbound_company_links(candidate_html, company_name, input_trade_names)
                for ob_url in outbound:
                    ob_host = urlparse(ob_url).netloc.lower().replace("www.", "")
                    if is_directory_host(ob_host):
                        continue
                    ob_page = await osint_fetch(ob_url, wait_ms=600)
                    ob_text = clean_html_to_markdown(ob_page["html"])
                    if FOREIGN_LOCATION_RE.search(ob_text) and not CANADA_RE.search(ob_text):
                        log.append(f"Rejected foreign domain from directory link: {ob_host}")
                        continue
                    domain = ob_host
                    log.append(f"Domain extracted from directory outbound link: {domain}")
                    print(f"      Domain from directory outbound: {domain}", flush=True)
                    add_raw_source(ob_url, ob_page["html"],
                        ["domain_verification", "directory_outbound"],
                        "directory extracted domain")
                    sync_state()
                    break
                continue

            # the owner is listed here (clinic, office under another name)
            if (WORKER_EXTRAS and person_name and host and "." in host and not is_directory_host(host)
                    and person_mentioned(candidate_text, person_name) and locality_ok(candidate_text, city_str)):
                domain = host
                domain_source = "person"
                log.append(f"{person_name} is listed on {host}: using it as the company's website")
                add_raw_source(u, candidate_html, ["domain_verification", "person_mention"], "person's workplace")
                sync_state()
                break

            # company site?
            if host and "." in host and trusted_company_page(candidate_text, u, company_name, body.neq, None):
                if FOREIGN_LOCATION_RE.search(candidate_text) and not CANADA_RE.search(candidate_text):
                    log.append(f"Rejected foreign lookalike domain: {host}")
                    continue
                if not name_matches_host(company_name, input_trade_names, host):
                    log.append(f"Rejected unrelated domain: {host}")
                    continue
                if WORKER_EXTRAS and not locality_ok(candidate_text, city_str):
                    log.append(f"Rejected {host}: same name but nothing in Quebec or {city_str or 'the city'} (another company?)")
                    continue
                domain = host
                domain_source = "search"
                log.append(f"Validated Canadian domain: {domain}")
                print(f"      Validated domain: {domain}", flush=True)
                add_raw_source(
                    u, candidate_html,
                    ["domain_verification", "company_mention"],
                    "domain discovery page"
                )
                sync_state()
                break

    # registry copies (quebecentreprises, can1business...)
    is_numbered = bool(re.search(r"\b\d{4}[ -]?\d{4}\b|\b\d{6,8}\b", clean_name))
    if (not domain or is_numbered or (WORKER_EXTRAS and body.neq)) and src_on("registry"):
        if is_numbered:
            log.append(f"Numbered corporation detected: querying Canadian business registry records for '{clean_name}'")
        reg_queries = [
            f"{clean_name} Quebec registre entreprises",
            f"{clean_name} can1business",
        ]
        if WORKER_EXTRAS and body.neq:
            reg_queries.insert(0, f'"{body.neq}"')
        for rq in reg_queries:
            r_urls = await search(
                rq,
                lambda h: any(k in h for k in ("can1business.com", "b2bhint.com", "quebecentreprises.com", "companies-canada.ca", "registre")) and "opengovca.com" not in h,
                allow_browser=True,
            )
            for ru in r_urls[:3]:
                cand = await osint_fetch(ru, wait_ms=600)
                cand_html = unmask_cloudflare_emails(cand["html"])
                cand_text = clean_html_to_markdown(cand_html)
                if cand_text and (clean_name.lower() in cand_text.lower() or (body.neq and body.neq in cand_text)):
                    add_raw_source(ru, cand_html, ["registry_record", "trade_name_dba", "administrators"], "registry mirror")
                    emails += clean_emails(EMAIL_RE.findall(cand_html))
                    phones += extract_valid_phones(cand_text)
                    people += extract_people_from_markdown(cand_text)
                    if not address:
                        addr_m = re.search(r"\b\d+[\w\s,.-]+(?:Québec|Quebec|Montréal|Montreal|Laval|QC)[\w\s,.-]+[A-Z]\d[A-Z]\s*\d[A-Z]\d\b", cand_text)
                        if addr_m:
                            address = addr_m.group(0).strip()
                    log.append(f"Registry match: {urlparse(ru).netloc}")
                    break

    # still no site: search by address
    if not domain and (body.address or address):
        search_addr = body.address or address
        log.append(f"Searching by address: '{search_addr}'")
        addr_q = f'"{search_addr}" {city_str} Quebec contact courriel'
        addr_urls = await search(
            addr_q,
            lambda h: not any(s in h for s in (*BAD_HOSTS, "facebook.com", "linkedin.com")),
            allow_browser=True,
        )
        for au in addr_urls[:4]:
            cand = await osint_fetch(au, wait_ms=600)
            cand_html = unmask_cloudflare_emails(cand["html"])
            cand_text = clean_html_to_markdown(cand_html)
            host = urlparse(au).netloc.lower().replace("www.", "")
            if not host or "." not in host or any(b in host for b in BAD_HOSTS) or is_directory_host(host):
                continue
            # the page must be about this company
            if not trusted_company_page(cand_text, au, company_name, body.neq, None):
                log.append(f"Address search candidate {host} skipped: page does not mention company '{company_name}'")
                continue
            if not name_matches_host(company_name, input_trade_names, host):
                log.append(f"Address search candidate {host} skipped: host does not match company '{company_name}'")
                continue
            add_raw_source(au, cand_html, ["address_fallback_match", "contact_info"], "address search match")
            emails += clean_emails(EMAIL_RE.findall(cand_html))
            phones += extract_valid_phones(cand_text)
            people += extract_people_from_markdown(cand_text)
            if not domain:
                domain = host
                log.append(f"Domain discovered via address search: {domain}")
                break

    if WORKER_EXTRAS and src_on("directories"):
        try:
            dir_hits = await search(
                f"{search_name} {city_str} pages jaunes 411",
                lambda h: is_directory_host(urlparse(h).netloc.lower().replace("www.", "")),
                allow_browser=True,
            )
        except Exception as e:
            dir_hits = []
            log.append(f"Directory search failed: {e}")
        opened = 0
        for du in dir_hits[:6]:
            if opened >= 3:
                break
            dhost = urlparse(du).netloc.lower().replace("www.", "")
            if not src_on("registry") and any(x in dhost for x in ("b2bhint", "opencorporates", "opengovca", "can1business")):
                continue
            opened += 1
            dpage = await osint_fetch(du, wait_ms=700)
            dhtml = unmask_cloudflare_emails(dpage.get("html", ""))
            dtext = clean_html_to_markdown(dhtml)
            if not dtext or not trusted_company_page(dtext, du, company_name, body.neq, None):
                continue
            # listings show other businesses too: first phone only
            dphones = extract_valid_phones(dtext)[:1]
            phones += dphones
            add_raw_source(du, dhtml, ["directory_listing", "phone", "website_link"], f"directory:{dhost}")
            log.append(f"Directory listing: {du}" + (f" (phone {dphones[0]})" if dphones else ""))
            if not domain:
                for ob_url in extract_outbound_company_links(dhtml, company_name, input_trade_names):
                    ob_host = urlparse(ob_url).netloc.lower().replace("www.", "")
                    if ob_host and not is_directory_host(ob_host) and not any(b in ob_host for b in BAD_HOSTS):
                        domain = ob_host
                        domain_source = "directory"
                        log.append(f"Website taken from the directory listing: {domain}")
                        break
        sync_state()

    # foreign look-alike?
    if domain and not is_directory_host(domain):
        try:
            verify_page = await osint_fetch(f"https://{domain}", wait_ms=600)
            verify_text = clean_html_to_markdown(verify_page["html"])
            if FOREIGN_LOCATION_RE.search(verify_text) and not CANADA_RE.search(verify_text):
                log.append(f"Domain {domain} rejected at final foreign-check")
                domain = None
            elif WORKER_EXTRAS and domain_source != "maps":
                foreign_why = foreign_site_reason(domain, verify_text)
                if foreign_why:
                    log.append(f"Domain {domain} rejected: {foreign_why}")
                    print(f"      [CANADA] Rejected {domain}: {foreign_why}", flush=True)
                    domain = None
        except Exception:
            pass

    # DNS + certificate logs
    if domain:
        sf_info = await spiderfoot_recon_domain(domain)
        if sf_info["mail_provider"] != "Unknown":
            log.append(f"SpiderFoot: Identified infrastructure -> {sf_info['mail_provider']}")

        harvester_emails, subdomains = await harvester_passive_discovery(domain, clean_name)
        if harvester_emails:
            emails += harvester_emails
            log.append(f"theHarvester: Found {len(harvester_emails)} passive email targets")
            add_raw_source(
                f"crt.sh domain search: {domain}",
                str(harvester_emails[:500]),
                ["crt_sh_certificate_emails", "duckduckgo_dork_emails"],
            )
        if subdomains:
            log.append(f"theHarvester: Mapped subdomains -> {', '.join(subdomains[:4])}")

    tier1_pages: List[str] = []
    home_html = ""

    # crawl the site
    if domain:
        base = f"https://{domain}"
        print(f"   [CRAWL] Crawling https://{domain} and leadership sub-pages...", flush=True)

        PRIORITY_PATH_HINTS = (
            "contact", "joindre", "coordonnees", "coordonnées", "a-propos", "apropos", "propos",
            "about", "equipe", "équipe", "team", "direction", "notre-entreprise", "staff",
            "leadership", "management", "people", "ppl", "nos-gens", "gens", "board",
            "administrateurs", "conseil", "administration", "gouvernance", "directors",
            "executives", "partners", "associates", "dentiste", "docteur", "chirurgien",
            "avocat", "notaire", "medecin", "médecin", "gestion", "membres", "dr-",
            "owner", "founder", "president", "presidence", "qui-sommes-nous", "quisommesnous",
            "services", "practitioner", "doctor", "profile", "bio"
        )

        def is_priority_link(text_and_url: str) -> bool:
            return any(k in text_and_url.lower() for k in PRIORITY_PATH_HINTS)

        home = await osint_fetch(base)
        if WORKER_EXTRAS and not home.get("html"):
            for alt in (f"https://www.{domain}", f"http://{domain}", f"http://www.{domain}"):
                alt_r = await fetch_text(alt, wait_ms=900, allow_browser=False)
                if alt_r.get("html") and not is_block_page(alt_r["html"]):
                    home, base = alt_r, alt
                    log.append(f"Homepage loaded from {alt} (https://{domain} did not answer)")
                    break
            if not home.get("html") and not home.get("blocked"):
                br_r = await fetch_text(base, wait_ms=1500, allow_browser=True)
                if br_r.get("html") and not is_block_page(br_r["html"]):
                    home = br_r
                    log.append(f"Homepage loaded with the browser: {base}")
            if not home.get("html"):
                log.append(f"Homepage of {domain} could not be read (blocked or down)")
        home_html = unmask_cloudflare_emails(home.get("html", ""))
        add_raw_source(
            base, home_html,
            ["homepage_venue_links", "contact_page_links", "href_attributes"],
            "site discovery"
        )

        soup_home = BeautifulSoup(home_html, "html.parser")
        tier1_pages: List[str] = []
        tier2_pages: List[str] = []

        for a in soup_home.select("a[href]"):
            raw_href = a.get("href", "").strip()
            if not raw_href or raw_href.startswith(("#", "javascript:", "mailto:", "tel:")):
                continue
            full_url = urljoin(base, raw_href)
            parsed = urlparse(full_url)
            if any(parsed.path.lower().endswith(ext) for ext in STATIC_ASSET_EXTENSIONS):
                continue
            if WORKER_EXTRAS and is_foreign_locale_path(full_url):
                continue
            if parsed.netloc.lower().replace("www.", "") == domain:
                combo = (a.get_text() or "").lower() + " " + raw_href.lower()
                if is_priority_link(combo):
                    if full_url not in tier1_pages:
                        tier1_pages.append(full_url)
                else:
                    if full_url not in tier2_pages:
                        tier2_pages.append(full_url)

        # no contact/team link on the homepage: try /contact, /nous-joindre ...
        prefetched: Dict[str, str] = {}
        if WORKER_EXTRAS and not tier1_pages and src_on("deep_crawl"):
            probe_urls = [base + path for path in COMMON_CONTACT_PATHS]
            probes = await asyncio.gather(
                *(fetch_text(u, allow_browser=False) for u in probe_urls), return_exceptions=True
            )
            for u, r in zip(probe_urls, probes):
                if not isinstance(r, dict) or not r.get("ok") or not r.get("html"):
                    continue
                final = urlparse(r.get("url") or u)
                if final.netloc.lower().replace("www.", "") != domain or final.path.strip("/") == "":
                    continue  # redirected to the homepage or off-site
                final_url = r.get("url") or u
                if final_url not in tier1_pages:
                    tier1_pages.append(final_url)
                    prefetched[final_url] = r["html"]
            if prefetched:
                log.append(f"Contact pages found by direct address: {', '.join(prefetched)}")

        if WORKER_EXTRAS and src_on("deep_crawl"):
            try:
                from_sitemap = [u for u in await sitemap_priority_urls(base, domain, is_priority_link)
                                if u not in tier1_pages]
            except Exception:
                from_sitemap = []
            if from_sitemap:
                tier1_pages = from_sitemap[:10] + tier1_pages
                log.append(f"sitemap.xml: {len(from_sitemap)} contact/team/about pages added")

        # contact / team pages first
        crawl_queue: List[str] = [base] + tier1_pages + tier2_pages
        seen = set()
        page_cap = body.max_pages if src_on("deep_crawl") else min(body.max_pages, 5)

        while crawl_queue and len(seen) < page_cap:
            p = crawl_queue.pop(0)
            if p in seen:
                continue
            seen.add(p)

            if p == base and home_html:
                page_html = home_html
            elif p in prefetched:
                page_html = prefetched[p]
            else:
                r = await osint_fetch(p)
                if not r.get("ok", True) or (r.get("status", 200) >= 400):
                    continue
                page_html = unmask_cloudflare_emails(r.get("html", ""))

            if not page_html or len(page_html) < 200:
                continue
            if WORKER_EXTRAS and is_block_page(page_html):
                log.append(f"Skipped firewall/blocked page: {p}")
                continue

            markdown_content = clean_html_to_markdown(page_html)
            if WORKER_EXTRAS and sum(len(t) for t in site_text_parts) < 800_000:
                site_text_parts.append(deaccent(markdown_content))

            extraction_summary = []
            emails_found = clean_emails(EMAIL_RE.findall(page_html))
            if emails_found:
                extraction_summary.append("email_regex")
            phones_found = extract_valid_phones(markdown_content)
            if phones_found:
                extraction_summary.append("phone_regex")

            dom_people = extract_people_from_dom(page_html)
            if dom_people:
                extraction_summary.append("dom_people_cards")
                for dp in dom_people:
                    clean_dp = dp["name"].lower()
                    if not any(x["name"].lower() == clean_dp for x in people):
                        people.append(dp)
                    if dp.get("email"):
                        emails.append(dp["email"])
                    if dp.get("phone"):
                        phones.append(dp["phone"])

            extracted_people = extract_people_from_markdown(markdown_content)
            if extracted_people:
                extraction_summary.append("exec_people_pattern")
                for ep in extracted_people:
                    clean_ep = ep["name"].lower()
                    if not any(x["name"].lower() == clean_ep for x in people):
                        people.append(ep)

            emails += emails_found
            phones += phones_found

            if WORKER_EXTRAS:
                extras = extract_page_extras(page_html)
                if extras["found"]:
                    extraction_summary += extras["found"]
                    emails += extras["emails"]
                    phones += extras["phones"]
                    for xp in extras["people"]:
                        if not any(x["name"].lower() == xp["name"].lower() for x in people):
                            people.append(xp)

            page_soup = BeautifulSoup(page_html, "html.parser")
            for a in page_soup.select("a[href]"):
                h = a.get("href", "")
                for net in ("linkedin.com", "facebook.com", "instagram.com", "x.com"):
                    if net in h and net not in socials:
                        socials[net] = h

            if not address:
                m = re.search(
                    r"\d{1,5}[^,\n]{3,60},\s*[A-Za-zÀ-ÿ\-\s']{2,40},?\s*(QC|Qu[ée]bec|ON)[^,\n]{0,20}[A-Z]\d[A-Z]\s?\d[A-Z]\d",
                    markdown_content,
                )
                if m:
                    address = m.group(0)

            # queue links found on this page
            for a in page_soup.select("a[href]"):
                sub_href = a.get("href", "").strip()
                if not sub_href or sub_href.startswith(("#", "javascript:", "mailto:", "tel:")):
                    continue
                sub_full = urljoin(p, sub_href)
                sub_parsed = urlparse(sub_full)
                if WORKER_EXTRAS and (any(sub_parsed.path.lower().endswith(ext) for ext in STATIC_ASSET_EXTENSIONS)
                                      or is_foreign_locale_path(sub_full)):
                    continue
                if WORKER_EXTRAS and is_crawl_trap(sub_full):
                    continue
                if sub_parsed.netloc.lower().replace("www.", "") == domain:
                    if sub_full not in seen and sub_full not in crawl_queue:
                        combo = (a.get_text() or "").lower() + " " + sub_href.lower()
                        if is_priority_link(combo):
                            crawl_queue.insert(0, sub_full)
                        else:
                            crawl_queue.append(sub_full)

            add_raw_source(
                p, page_html,
                extraction_summary if extraction_summary else ["general_html_parse"],
                "site crawl"
            )
            log.append(f"Crawled {p} (Found {len(people)} people, {len(emails)} emails so far)")
            if WORKER_EXTRAS:
                sync_state()  # a deadline during the crawl keeps what was found up to here

    if WORKER_EXTRAS and domain:
        # email only drawn by JavaScript: render the contact page once
        own_emails = [e for e in clean_emails(emails) if e.endswith("@" + domain)]
        contact_pages = [u for u in tier1_pages if any(k in u.lower() for k in ("contact", "joindre", "coordonn"))]
        if not own_emails and contact_pages and browser_budget > 0:
            browser_budget -= 1
            try:
                rendered = await render(RenderIn(url=contact_pages[0], wait_ms=2000), x_worker_secret=WORKER_SECRET or None)
                r_html = unmask_cloudflare_emails(rendered.get("html", ""))
                if r_html and not is_block_page(r_html):
                    r_emails = clean_emails(EMAIL_RE.findall(r_html))
                    emails += r_emails
                    phones += extract_valid_phones(clean_html_to_markdown(r_html))
                    for dp in extract_people_from_dom(r_html):
                        if not any(x["name"].lower() == dp["name"].lower() for x in people):
                            people.append(dp)
                    if r_emails:
                        log.append(f"Contact page rendered in the browser: {', '.join(r_emails[:5])}")
            except Exception as e:
                log.append(f"Browser render of {contact_pages[0]} failed: {e}")

        # linked sites of the other trade names (baldwin.studio)
        sister_words = {w for w in name_tokens(clean_name, *input_trade_names) if len(w) >= 4 and w not in GUESS_SKIP_WORDS}
        sister_hosts: List[str] = []
        for a in BeautifulSoup(home_html or "", "html.parser").select("a[href]"):
            h = urlparse(urljoin(f"https://{domain}", a.get("href", ""))).netloc.lower().replace("www.", "")
            if (h and h != domain and h not in sister_hosts and not is_directory_host(h)
                    and not any(b in h for b in BAD_HOSTS)
                    and not any(sn in h for sn in ("facebook.", "instagram.", "linkedin.", "twitter.", "youtube.", "x.com", "tiktok."))
                    and any(w in h.split(".")[0] for w in sister_words)):
                sister_hosts.append(h)
        for sh in sister_hosts[:2]:
            urls_to_try = [f"https://{sh}"] + [f"https://{sh}{path}" for path in COMMON_CONTACT_PATHS[:5]]
            pages = await asyncio.gather(*(fetch_text(u, allow_browser=False) for u in urls_to_try), return_exceptions=True)
            got_e: List[str] = []
            sis_txt = " ".join(clean_html_to_markdown(pg["html"]) for pg in pages
                               if isinstance(pg, dict) and pg.get("html") and not is_block_page(pg["html"]))
            sis_low = deaccent(sis_txt)
            sis_label = sh.split(".")[0]
            sis_other = [w for w in name_tokens(clean_name, *input_trade_names) if w not in sis_label]
            sis_foreign = (bool(FOREIGN_LOCATION_RE.search(sis_txt) and not CANADA_RE.search(sis_txt))
                           or foreign_site_reason(sh, sis_txt) is not None)
            # the word in the host (sports in sportshopen) proves nothing, another word of the name has to be there
            sis_named = any(word_in(w, sis_low) for w in (sis_other or sister_words))
            if sis_foreign or not (sis_named or locality_ok(sis_txt, city_str)):
                log.append(f"Linked site {sh} skipped: not about this company")
                continue
            for u, pg in zip(urls_to_try, pages):
                if not isinstance(pg, dict) or not pg.get("html") or is_block_page(pg["html"]):
                    continue
                s_html = unmask_cloudflare_emails(pg["html"])
                s_txt = clean_html_to_markdown(s_html)
                found_e = [e for e in clean_emails(EMAIL_RE.findall(s_html)) if e.endswith("@" + sh) or e.endswith("@" + domain)]
                got_e += found_e
                emails += found_e
                phones += extract_valid_phones(s_txt)
                for dp in extract_people_from_dom(s_html) + extract_people_from_markdown(s_txt):
                    if not any(x["name"].lower() == dp["name"].lower() for x in people):
                        people.append(dp)
                add_raw_source(u, s_html, ["sister_site", "email_regex", "phone_regex"], f"sister site:{sh}")
            log.append(f"Sister website {sh} (other trade name) checked" + (f": {', '.join(sorted(set(got_e))[:5])}" if got_e else ""))
        sync_state()

    # address guesses from names (old behaviour): only when a request asks for them with
    # generate_patterns=true. The web app never does; only published addresses are returned.
    skip_patterns = WORKER_EXTRAS and body.generate_patterns is not True
    if domain and people and skip_patterns:
        log.append("Permutator skipped: no guessed emails, only addresses published on pages")
    if domain and people and not skip_patterns:
        seen_emails_for_pattern = set(emails)
        for p_entry in people[:6]:
            candidates = generate_candidate_permutations(p_entry["name"], domain)
            unused_patterns = [c for c in candidates if c not in seen_emails_for_pattern]
            if unused_patterns:
                emails.append(unused_patterns[0])
                seen_emails_for_pattern.add(unused_patterns[0])
                p_entry["email"] = unused_patterns[0]
                log.append(f"Permutator: Generated unique email for {p_entry['name']}")

    # social pages
    social_targets = [
        ("facebook.com", "facebook.com", f'site:facebook.com "{search_name}" {city_str}'),
        ("instagram.com", "instagram.com", f'site:instagram.com "{search_name}" {city_str}'),
        ("linkedin.com/company", "linkedin.com", f'site:linkedin.com/company "{search_name}" {city_str}'),
        ("linkedin.com/in", "linkedin.com/in", f'site:linkedin.com/in "{search_name}" (president OR propriétaire OR directeur OR owner OR ceo OR fondat)'),
    ]
    for platform_key, social_key, sq in social_targets:
        if not src_on({"facebook.com": "facebook", "instagram.com": "instagram"}.get(social_key, "linkedin")):
            continue
        if social_key in socials and social_key != "linkedin.com/in":
            continue
        saver_on = WORKER_EXTRAS and sources.get("credit_saver", False)
        if saver_on:
            pause = social_search_paused(social_key)
            if pause:
                log.append(f"{social_key} search skipped to save Serper credits: {pause}")
                continue
        before_social = (len(emails), len(phones), len(people), social_key in socials, domain)
        try:
            found = await search(sq.strip())
            for candidate_url in found[:3]:
                host = urlparse(candidate_url).netloc.lower().replace("www.", "")
                if platform_key.split("/")[0] not in host:
                    continue

                candidate = await osint_fetch(candidate_url, wait_ms=600)
                candidate_html = unmask_cloudflare_emails(candidate.get("html", ""))
                candidate_text = clean_html_to_markdown(candidate_html)

                add_raw_source(
                    candidate_url, candidate_html,
                    ["meta_description", "profile_summary", "href_links", "contact_info"],
                    f"social:{social_key}"
                )

                if trusted_company_page(candidate_text, candidate_url, company_name, body.neq, domain):
                    if social_key != "linkedin.com/in":
                        socials[social_key] = candidate_url
                        log.append(f"Validated Canadian {social_key}: {candidate_url}")

                    social_emails = clean_emails(EMAIL_RE.findall(candidate_html))
                    if social_emails:
                        emails += social_emails
                        log.append(f"Social {social_key}: Extracted {len(social_emails)} email(s)")

                    social_phones = extract_valid_phones(candidate_text)
                    if social_phones:
                        phones += social_phones
                        log.append(f"Social {social_key}: Extracted {len(social_phones)} phone(s)")

                    if not domain:
                        outbound_social = extract_outbound_company_links(candidate_html, company_name, input_trade_names)
                        for ob_url in outbound_social:
                            ob_host = urlparse(ob_url).netloc.lower().replace("www.", "")
                            if not is_directory_host(ob_host) and name_matches_host(company_name, input_trade_names, ob_host):
                                domain = ob_host
                                log.append(f"Domain extracted from social outbound profile: {domain}")
                                break

                    if "linkedin.com/in" in candidate_url:
                        lp_people = extract_people_from_markdown(candidate_text) + extract_people_from_dom(candidate_html)
                        soup_l = BeautifulSoup(candidate_html, "html.parser")
                        title_el = soup_l.find("title")
                        if title_el:
                            t_txt = title_el.get_text(" ", strip=True)
                            t_parts = [p.strip() for p in re.split(r"[-–|•]", t_txt) if p.strip()]
                            if t_parts:
                                cand_p_name = clean_person_name(t_parts[0])
                                if is_valid_person_name(cand_p_name):
                                    cand_p_title = t_parts[1] if len(t_parts) > 1 and not any(w in t_parts[1].lower() for w in ("linkedin", "profile")) else "Executive"
                                    lp_people.append({"name": cand_p_name, "title": cand_p_title, "email": None, "phone": None})
                        for lp in lp_people:
                            if not any(x["name"].lower() == lp["name"].lower() for x in people):
                                people.append(lp)
                                log.append(f"LinkedIn Executive identified: {lp['name']} ({lp.get('title')})")

                    break
            if found and social_key not in socials and social_key != "linkedin.com/in":
                log.append(f"{social_key}: Rejected non-matching search results")
        except Exception as e:
            log.append(f"{social_key} search failed: {e}")
        if saver_on:
            gave = (len(emails), len(phones), len(people), social_key in socials, domain) != before_social
            if note_social_search(social_key, gave):
                log.append(f"{social_key}: the last {SOCIAL_SAVER_EMPTY_RUN} searches found nothing for any company - "
                           f"skipped for the next {SOCIAL_SAVER_PAUSE} companies to save Serper credits, then tried again")

    # a contact named in the uploaded file: look for that person's own published address
    known_raw = (body.contact_name or "").strip() if WORKER_EXTRAS else ""
    known_name = clean_person_name(known_raw) if known_raw else ""
    if known_name and is_valid_person_name(known_name):
        k_parts = [w for w in re.split(r"[^a-z]+", deaccent(known_name)) if len(w) >= 2]
        k_first = k_parts[0] if len(k_parts) >= 2 else ""
        k_last = k_parts[-1] if k_parts else ""

        def is_known_email(e: str) -> bool:
            local = re.sub(r"[^a-z]", "", deaccent(e.split("@")[0]))
            if len(k_last) >= 3 and k_last in local:
                return (not k_first or k_first in local or local in (k_last, k_first[0] + k_last, k_last + k_first[0]))
            # michel@anipak.ca: first name alone, only on the company's own domain
            return bool(k_first and len(k_first) >= 4 and local == k_first and domain and e.endswith("@" + domain))

        own = next((e for e in emails if is_known_email(e)), None)
        if not own:
            k_query = f'"{known_name}" "{domain}"' if domain else f'"{known_name}" "{clean_name}" courriel'
            try:
                for u in (await search(k_query, lambda h: not any(b in h for b in BAD_HOSTS)))[:3]:
                    pg = await fetch_text(u, allow_browser=False)
                    k_html = unmask_cloudflare_emails(pg.get("html") or "")
                    if not k_html or is_block_page(k_html):
                        continue
                    k_txt = clean_html_to_markdown(k_html)
                    found_k = [e for e in clean_emails(EMAIL_RE.findall(k_html)) if is_known_email(e) and extras_email_ok(e)]
                    on_site = [e for e in found_k if domain and (e.endswith("@" + domain) or e.endswith("." + domain))]
                    if on_site or (found_k and trusted_company_page(k_txt, u, company_name, body.neq, domain)):
                        own = (on_site or found_k)[0]
                        emails.append(own)
                        add_raw_source(u, k_html, ["known_contact_email"], "contact from the uploaded file")
                        break
            except Exception as e:
                log.append(f"Search for {known_name} failed: {e}")
        entry = next((p for p in people if deaccent(p["name"]) == deaccent(known_name)), None)
        if not entry:
            entry = {"name": known_name, "title": (body.contact_title or "").strip(), "email": None}
            people.insert(0, entry)
        if own and not entry.get("email"):
            entry["email"] = own
        log.append(f"Contact from the uploaded file: {known_name}" + (f" -> {own}" if own else " (no published address of their own found)"))
        sync_state()

    # nobody found yet: search for the owner / president
    if not people:
        try:
            exec_query = f'"{clean_name}" (président OR propriétaire OR directeur OR dentiste OR dirigeant OR fondateur)'
            exec_hits = await search(exec_query)
            for candidate_url in exec_hits[:3]:
                candidate = await osint_fetch(candidate_url, wait_ms=600)
                candidate_html = unmask_cloudflare_emails(candidate.get("html", ""))
                candidate_text = clean_html_to_markdown(candidate_html)
                if trusted_company_page(candidate_text, candidate_url, company_name, body.neq, domain):
                    found_execs = extract_people_from_dom(candidate_html) + extract_people_from_markdown(candidate_text)
                    for fe in found_execs:
                        if not any(x["name"].lower() == fe["name"].lower() for x in people):
                            people.append(fe)
                            log.append(f"Public search executive identified: {fe['name']} ({fe.get('title')})")
                    if people:
                        break
        except Exception as e:
            log.append(f"Executive search failed: {e}")

    # sites added by the user
    for extra in targets:
        try:
            hits = await search(f"site:{extra} {clean_name}")
            for u in hits[:2]:
                r = await osint_fetch(u, wait_ms=1000)
                html_content = r["html"]
                txt = clean_html_to_markdown(html_content)

                emails_in_page = EMAIL_RE.findall(txt)
                phones_in_page = extract_valid_phones(txt)
                add_raw_source(
                    u, html_content,
                    ["custom_site_emails", "custom_site_phones", "contact_forms"],
                    f"extra_site:{extra}"
                )

                if not trusted_company_page(txt, u, company_name, body.neq, domain):
                    log.append(f"Extra site rejected (company mismatch): {u}")
                    continue
                emails += emails_in_page
                phones += phones_in_page
                log.append(f"Extra site {extra}: {u}")
        except Exception as e:
            log.append(f"Extra site {extra} failed: {e}")

    # personal addresses before info@ / contact@
    cleaned_all_emails = clean_emails(emails)
    exec_emails = []
    generic_emails = []
    for em in cleaned_all_emails:
        if any(em.startswith(p) for p in GENERIC_PREFIXES):
            generic_emails.append(em)
        else:
            exec_emails.append(em)

    site_path_words: Set[str] = set()
    if WORKER_EXTRAS:
        for src in raw_execution_sources:
            path = urlparse(src.get("url") or "").path.lower()
            site_path_words.update(w for w in re.split(r"[^a-z0-9]+", path) if len(w) >= 5)
    own_site_text: Optional[str] = "\n".join(site_text_parts) if WORKER_EXTRAS else None
    if domain:
        exec_emails.sort(key=lambda e: 0 if e.endswith("@" + domain) else 1)
        generic_emails.sort(key=lambda e: 0 if e.endswith("@" + domain) else 1)
        for em in exec_emails:
            if em.endswith("@" + domain):
                derived = derive_executive_from_email(em, domain, site_path_words if WORKER_EXTRAS else None)
                if derived and WORKER_EXTRAS:
                    owner = person_for_mailbox(people, em)
                    if owner is not None:
                        owner["email"] = em
                        log.append(f"Email {em} belongs to {owner['name']} ({owner.get('title') or 'no title'})")
                        continue
                    # nobody found on the pages owns it: a name is read from the mailbox only
                    # when that surname is written on the company's own pages
                    if derive_executive_from_email(em, domain, site_path_words, own_site_text) is None:
                        log.append(f"No name taken from {em}: its letters are not a name written on the company's pages")
                        derived = None
                if derived and not any(p["name"].lower() == derived["name"].lower() for p in people):
                    people.append(derived)
                    log.append(f"Derived executive contact from email {em}: {derived['name']}")

    emails = exec_emails + generic_emails
    phones = clean_phones(phones)[:5]
    verified_mx = {e: mx_ok(e.split("@")[-1]) for e in emails[:10]}

    # cross-check outside addresses
    cross: Dict[str, Any] = {}

    async def check_identifier(value: str, kind: str):
        try:
            rc = await reverse_check(value, kind, company_name, body.neq, domain)
            return value, rc, None
        except Exception as ex:
            return value, None, ex

    # addresses on the company domain come from its own site; only check the others
    to_check_emails = [e for e in emails if not (domain and e.endswith("@" + domain))][:2]
    maps_phone = maps_result.get("phone") if isinstance(maps_result, dict) else None
    to_check_phones = [p for p in phones if p != maps_phone][:1]

    checks = await asyncio.gather(
        *(check_identifier(e, "email") for e in to_check_emails),
        *(check_identifier(p, "phone") for p in to_check_phones),
    )
    for value, rc, error in checks:
        if rc:
            cross[value] = rc
            log.append(f"Reverse check {value}: {rc['confirmations']} confirmed, {rc['unrelated']} unrelated")
        elif error:
            log.append(f"Reverse check {value} failed: {error}")

    emails = [e for e in emails if not cross.get(e, {}).get("conflicting")]
    phones = [p for p in phones if not cross.get(p, {}).get("conflicting")]
    emails.sort(
        key=lambda e: (
            -cross.get(e, {}).get("confirmations", 0),
            1 if any(e.startswith(p) for p in GENERIC_PREFIXES) else 0,
            0 if domain and e.endswith("@" + domain) else 1,
        )
    )
    trusted_emails = [
        e for e in emails
        if cross.get(e, {}).get("matched") or (domain and e.endswith("@" + domain))
    ]

    if raw_execution_sources:
        for src in raw_execution_sources[:15]:
            url = src.get("url", "")
            source_type = src.get("selector", "general")
            points = "; ".join(src.get("extraction_points", []))
            log.append(f"[RAW EXECUTION] {url} | Source: {source_type} | Points: {points}")

    if WORKER_EXTRAS and person_name and not any(
            deaccent(p.get("name") or "") == deaccent(person_name) for p in people):
        people.insert(0, {"name": person_name, "title": "Propriétaire", "email": None, "phone": None})

    seen_people = set()
    deduped_people = []
    for p in people:
        name_clean = (p.get("name") or "").strip()
        if name_clean and name_clean.lower() not in seen_people:
            seen_people.add(name_clean.lower())
            if (WORKER_EXTRAS and is_heading_not_person(name_clean, company_name)
                    and not (person_name and deaccent(name_clean) == deaccent(person_name))):
                log.append(f"Ignored '{name_clean}': a page heading or the company name, not a person")
                continue
            deduped_people.append(p)
    people = deduped_people

    # nobody by name: a "Direction - <company>" entry (the web app shows it only if asked)
    if not people and (domain or phones or emails):
        inst_email = next((e for e in emails if domain and e.endswith("@" + domain)), None)
        inst_phone = phones[0] if phones else None
        people.append({
            "name": f"Direction - {clean_name}",
            "title": "Direction / Contact Institutionnel",
            "email": inst_email,
            "phone": inst_phone
        })
        log.append(f"Institutional fallback created for '{clean_name}' (Direction)")

    return {
        "ok": True,
        "domain": domain,
        "emails": emails[: 40 if WORKER_EXTRAS else 10],
        "trusted_emails": trusted_emails[: 40 if WORKER_EXTRAS else 10],
        "email_mx": verified_mx,
        "phones": phones,
        "people": people[: 40 if WORKER_EXTRAS else 25],
        "address": address,
        "socials": socials,
        "linkedin": socials.get("linkedin.com"),
        "facebook": socials.get("facebook.com"),
        "cross_check": cross,
        "trail": log[-30:],
        "log": log,
        "raw_execution_sources": raw_execution_sources[:20],
    }


# ---------------------------------------------------------------- SMTP
class SmtpBase(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    host: str = ""
    port: int = 587
    security: str = "starttls"  # "ssl" | "starttls" | "none"
    username: Optional[str] = None
    password: Optional[str] = None
    from_email: str = ""
    from_name: Optional[str] = None
    reply_to: Optional[str] = None


class SmtpSendIn(SmtpBase):
    to: str = ""
    subject: str = ""
    text: str = ""
    html: str = ""


def _smtp_connect(cfg: SmtpBase):
    host = (cfg.host or "").strip()
    if not host:
        raise ValueError("No SMTP host provided.")
    port = int(cfg.port or (465 if cfg.security == "ssl" else 587))
    security = (cfg.security or "starttls").lower()

    if security == "ssl":
        server = smtplib.SMTP_SSL(host, port, timeout=SMTP_TIMEOUT, context=ssl.create_default_context())
    else:
        server = smtplib.SMTP(host, port, timeout=SMTP_TIMEOUT)
        server.ehlo()
        if security == "starttls":
            server.starttls(context=ssl.create_default_context())
            server.ehlo()

    if cfg.username and cfg.password:
        server.login(cfg.username, cfg.password)
    return server


def _smtp_error_message(e: Exception) -> str:
    if isinstance(e, smtplib.SMTPAuthenticationError):
        return f"Login rejected ({e.smtp_code}): {e.smtp_error.decode(errors='ignore') if isinstance(e.smtp_error, bytes) else e.smtp_error}"
    if isinstance(e, smtplib.SMTPRecipientsRefused):
        return f"Recipient refused: {e.recipients}"
    if isinstance(e, smtplib.SMTPSenderRefused):
        return f"Sender address refused: {e.sender}"
    if isinstance(e, smtplib.SMTPResponseException):
        detail = e.smtp_error.decode(errors="ignore") if isinstance(e.smtp_error, bytes) else e.smtp_error
        return f"SMTP error {e.smtp_code}: {detail}"
    if isinstance(e, (socket.timeout, TimeoutError)):
        return "Mail server timeout. Check host, port and firewall settings."
    if isinstance(e, ssl.SSLError):
        return f"TLS handshake failed: {e}. Switch between STARTTLS (587) and SSL (465)."
    if isinstance(e, (ConnectionRefusedError, socket.gaierror, OSError)):
        return f"Could not connect to the mail server: {e}"
    return str(e)


def _do_smtp_test(cfg: SmtpBase) -> Dict[str, Any]:
    server = None
    try:
        server = _smtp_connect(cfg)
        with suppress(Exception):
            server.noop()
        who = f" as {cfg.username}" if cfg.username else " (unauthenticated)"
        return {"ok": True, "message": f"Connected successfully to {cfg.host}:{cfg.port} over {cfg.security}{who}."}
    except Exception as e:
        return {"ok": False, "message": _smtp_error_message(e)}
    finally:
        if server:
            with suppress(Exception):
                server.quit()


def _do_smtp_send(cfg: SmtpSendIn) -> Dict[str, Any]:
    to = (cfg.to or "").strip()
    if not to or "@" not in to:
        return {"ok": False, "message": "Invalid recipient address."}
    from_email = (cfg.from_email or cfg.username or "").strip()
    if not from_email:
        return {"ok": False, "message": "No sender address configured."}

    msg = EmailMessage()
    msg["Subject"] = cfg.subject or "(no subject)"
    msg["From"] = formataddr((cfg.from_name or "", from_email)) if cfg.from_name else from_email
    msg["To"] = to
    if cfg.reply_to:
        msg["Reply-To"] = cfg.reply_to
    msg["Message-ID"] = make_msgid(domain=from_email.split("@")[-1])
    body_text = cfg.text or clean_html_to_markdown(cfg.html or "")
    msg.set_content(body_text or " ")
    if cfg.html:
        msg.add_alternative(cfg.html, subtype="html")

    server = None
    try:
        server = _smtp_connect(cfg)
        server.send_message(msg)
        return {"ok": True, "message": f"Delivered to {to}."}
    except Exception as e:
        return {"ok": False, "message": _smtp_error_message(e)}
    finally:
        if server:
            with suppress(Exception):
                server.quit()


@app.post("/smtp/test")
async def smtp_test(body: SmtpBase, x_worker_secret: Optional[str] = Header(None)):
    verify_auth(x_worker_secret)
    print(f"[SMTP] Testing connection to {body.host}:{body.port} ({body.security})...", flush=True)
    try:
        res = await asyncio.wait_for(asyncio.to_thread(_do_smtp_test, body), timeout=SMTP_TIMEOUT + 10)
        print(f"   [SMTP] Test result: {res.get('message')}", flush=True)
        return res
    except asyncio.TimeoutError:
        return {"ok": False, "message": f"SMTP test timed out after {SMTP_TIMEOUT + 10}s."}


@app.post("/smtp/send")
async def smtp_send(body: SmtpSendIn, x_worker_secret: Optional[str] = Header(None)):
    verify_auth(x_worker_secret)
    print(f"[SMTP] Sending email to {body.to} via {body.host}...", flush=True)
    try:
        result = await asyncio.wait_for(asyncio.to_thread(_do_smtp_send, body), timeout=SMTP_TIMEOUT + 20)
    except asyncio.TimeoutError:
        result = {"ok": False, "message": f"Sending timed out after {SMTP_TIMEOUT + 20}s."}
    app.state.stats["emails_sent" if result.get("ok") else "emails_failed"] += 1
    print(f"   [SMTP] Send result: {result.get('message')}", flush=True)
    return result
