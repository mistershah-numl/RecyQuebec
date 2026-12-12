# RECYC runner — Apify version

Same worker and runner as `osint-worker/`, with two changes:

1. **Google search through Apify** instead of Serper.
2. **Apify proxy with a new IP for every company**, and a second IP when a site
   blocks the first one (403, 429, CAPTCHA, firewall).

Everything else (crawl, emails, scoring, the web app, the database) is the same,
so a 100-row batch can be compared fairly with the normal runner.

`osint-worker/` is not touched. Use one runner or the other, not both at once.

## Apify account and token

1. Sign up at https://apify.com (the free plan comes with a small monthly credit).
2. Apify Console → **Settings → API & Integrations** → copy the **Personal API token**.
3. Apify Console → **Proxy**: check which proxy groups your plan includes
   (Datacenter, Residential, Google SERP) and their prices.

Put the token in the project's `.env` (the same file the normal worker uses):

```
APIFY_TOKEN=apify_api_xxxxxxxxxxxxxxxx
```

The proxy password is read from the token at start, so `APIFY_PROXY_PASSWORD`
can stay empty.

## Free plan or paid plan

- **Free plan**: Apify's proxy cannot be used from your own PC ("Proxy external access"
  is a paid feature). The runner sees this at start, reads pages directly, and searches
  Google through the actor `apify/google-search-scraper`, which runs on Apify's side.
  Price on the free tier: $0.0045 per Google results page. One actor start takes about
  a minute, so the searches a company needs are sent together in one run at the start
  of the row (about 65 s for 6 searches); searches that only come up later are skipped.
- **Paid plan with external access**: `APIFY_SEARCH=serp` (Google SERP proxy, 1–3 s per
  search) and a new proxy IP per company are used automatically.

Rough cost of 100 rows on the free tier: 2–8 searches per company → about $1.50–$3.50.
`APIFY_MAX_SEARCHES` (default 1000, about $4.50) stops Apify searches before the $5
monthly credit runs out.

## Settings (all optional, in `.env`)

| Setting | Default | Meaning |
|---|---|---|
| `APIFY_SEARCH` | `serp` | `serp` = Google through Apify's Google SERP proxy · `actor` = an Apify Store actor · `off` |
| `APIFY_SEARCH_ACTOR` | `apify/google-search-scraper` | actor used when `APIFY_SEARCH=actor` |
| `APIFY_MAX_SEARCHES` | `1000` | stop Apify searches after this many (per worker copy) — spending cap |
| `APIFY_ACTOR_MEMORY` | `2048` | MB per actor run (the account allows 16 GB at once) |
| `APIFY_ACTOR_WAIT` | `100` | seconds an actor run may take; pages finished by then are used, the run is stopped |
| `APIFY_ROTATE` | `1` | new proxy IP per company, and another one when a site blocks |
| `APIFY_PROXY_SCOPE` | `pages` | what goes through the proxy: `search`, `pages` (company and directory pages), `all` (also the browser) |
| `APIFY_PROXY_GROUPS` | empty | empty = datacenter; `RESIDENTIAL` = home IPs (fewer blocks, paid per GB) |
| `APIFY_PROXY_COUNTRY` | `CA` | country of the proxy IPs |
| `APIFY_KEEP_SERPER` | `0` | `1` = Serper is used as well (off, so the test measures Apify alone) |

## Start

Windows, from the project folder:

```
osint-worker\.venv\Scripts\python runner-apify\start.py
```

The first lines show what is on:

```
[APIFY] search: serp · proxy: yes · new IP per company: yes · max searches: 1000
```

It uses ports 8100 / 8101 (the normal worker uses 8000 / 8001) and shows up in the
web app as "<PC name> (Apify)".

Zip for another PC: `python runner-apify/start.py pack full others` → `runner-apify/recyc-runner-apify-others.zip`.

## The 100-row comparison

1. Stop the normal runner.
2. Start this one (above). In the web app, Settings → OSINT worker should show the
   same ngrok address (same `NGROK_DOMAIN`).
3. Upload the same 100 rows with the same batch options as the normal run
   (same AI setting, same threshold, same targets).
4. Download the log when it finishes. Compare: verified emails, emails at 4–5/5,
   domains found, rows that hit the deadline, time per row, and the
   `Search engines -> apify: …` lines against `serper: …` in the other log.
5. Apify Console → **Billing / Usage** shows what the 100 rows cost.

Lines to look for in the log:

- `apify: 9 searches, 31 links` — search results per company
- `blocked this IP (...) - trying a new Apify IP` — rotation at work
- `proxy not working (...) - going direct for 5 min` — proxy refused (no credit, group not in plan)
