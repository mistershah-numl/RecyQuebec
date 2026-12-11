# OSINT worker: one-command setup

One command starts everything: on your PC, a server, a supercomputer or Colab.

```bash
python osint-worker/start.py
```

## 1. First time (2 minutes)

You need Python 3.10–3.12. Node.js 20+ is optional; see "Two ways to run" below.

1. Open the `.env` file in the project folder and fill in these three lines:
   ```
   NGROK_AUTHTOKEN=your-ngrok-authtoken      # dashboard.ngrok.com → Your Authtoken
   NGROK_DOMAIN=your-name.ngrok-free.dev     # optional: your fixed ngrok address
   WORKER_SECRET=a-long-random-secret        # same value as web app → Settings
   ```
   `.env` already holds `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Leave them there.
2. Run `python osint-worker/start.py`.
   - The first time, it installs the Python packages, Chromium and ngrok by itself.
   - It then prints:
     ```
     Worker URL    : https://your-name.ngrok-free.dev
     Worker secret : ...
     ```
3. In the web app, open **Settings → OSINT worker**, paste both values and click **Test
   connection**. With a fixed `NGROK_DOMAIN`, the URL never changes. You paste it only once.

To stop, press **Ctrl-C**. Rows in progress finish, and the rest go back to the queue.

> Your worker (`main.py`) is the same one you ran on Colab. It now also reads emails
> written as `name [at] firm [dot] ca`, schema.org data and `tel:` links, and it tries
> `/contact`, `/nous-joindre` and `/a-propos` when the homepage has no link to them.
> Nothing it found before is removed. `WORKER_EXTRAS=0` in `.env` turns these extras off.

## 2. Two ways to run

| | **Web app mode** | **Dedicated runner** |
|---|---|---|
| Started by | `start.py --web-only`, or automatically when Node 20 / the service key is missing | `start.py` when `.env` has `SUPABASE_SERVICE_ROLE_KEY` and Node 20+ is installed |
| Who takes the rows | the web app (Vercel), **only while a batch page is open** | this machine, **also with the web app closed** |
| Rows at the same time | a few (one worker copy) | many: several worker copies on this machine |
| Batch page shows | *Processing: Web app* | *Processing: Dedicated runner · online* |

**"No dedicated runner online" is not an error.** It means web app mode. Rows go from the
web app through ngrok to your worker, which is what you did with Colab. The message only
says that the optional runner is not running.

For large batches (thousands of rows), use the dedicated runner:

1. Install Node.js 20+.
2. On your PC, run `npm run build:runner` once. This creates `osint-worker/batch-runner.mjs`.
   Commit it, or copy it to the server along with the other files.
3. Run `python osint-worker/start.py`. It detects everything by itself.

Choose **Rows processed at the same time** for each batch on the batch page. `start.py`
sets the machine maximum from the CPU count (`MAX_ROWS` in `.env` overrides it).

## 3. One-time database setup (Supabase)

In Supabase, open **SQL Editor** and run these two files, in this order:

1. `supabase/migrations/20261202120000_batch_performance_and_full_history.sql`
2. `supabase/migrations/20261202130000_dedicated_batch_runner.sql`

Without them, the batch page cannot show the runner, and the database-size check is off.

## 4. Nothing gets lost: local backups

Everything is written on this machine **in addition to** Supabase, in
`osint-worker/backups/`:

| File | What |
|---|---|
| `osint-results-<day>.jsonl` | **every** company the worker searched (both modes): what was asked, and every email, phone, person, website and social link found |
| `records-<day>.jsonl` | dedicated runner: every contact sent to the database, and whether it was saved |
| `batches/<batch>__<id>.contacts.csv` | dedicated runner: contacts per batch (opens in Excel) |
| `batches/<batch>__<id>.log` | dedicated runner: the full per-record log of the batch |
| `undelivered-job-logs.jsonl` | log lines the database refused |

To turn the worker results into Excel files, run:

```bash
python osint-worker/start.py export
```

This gives one `.csv` per day, with one company per line.

On Colab, if Google Drive is mounted, backups go to `MyDrive/recyc-backups`, so they
survive the session. You can choose any folder with `BACKUP_DIR=...`.

## 5. The database is protected

The dedicated runner watches Supabase all the time:

- **Slow or errors:** it takes fewer rows at a time, down to zero. It speeds up again
  once Supabase is healthy.
- **Not answering:** it waits. Results are still saved in `backups/`.
- **Almost full:** at 95% of `RUNNER_DB_LIMIT_MB` (default 500 MB, the Free plan), no new
  rows start. Download and delete old batch logs, or upgrade the plan; it continues by
  itself after that.
- **Bulk writes:** about 1 request every 2 s for logs instead of 1 per line, and one
  heartbeat for all rows.

The batch page shows the database state: *ok / slow / not answering / almost full*.

Log lines use about 15–20 KB per company, so 500 MB holds about 25,000 companies of logs.
Download the logs of finished batches (TXT) and delete them when space gets low.

## 6. Give the worker to someone else (e.g. a Linux supercomputer)

The other person only runs the worker. Your web app on Vercel reaches it through
ngrok, so they need **no database keys** and nothing else from the project.

**On your PC (once):**
1. Fill in `NGROK_AUTHTOKEN`, `NGROK_DOMAIN` and `WORKER_SECRET` in `.env`, and test
   with `python osint-worker/start.py`.
2. Stop it with Ctrl-C. Your ngrok address can be online from only one place at a time.
3. Run `python osint-worker/start.py pack`. This creates `osint-worker/recyc-worker.zip`.
   The zip holds `start.py`, `main.py`, `worker_backup.py`, `requirements.txt`, this
   guide, `start.sbatch` and a `.env` with only the ngrok token, the ngrok address and
   the worker secret.
4. Send the zip **privately**, because it contains your ngrok token.

**On the supercomputer:**
```bash
unzip recyc-worker.zip && cd recyc-worker
nano start.sbatch          # set --account, --time, --cpus-per-task, --mem
sbatch start.sbatch        # or, on a normal Linux server:  python3 start.py
tail -f recyc-*.out        # shows "Worker URL : https://..." when ready
```

`start.py` installs everything by itself and starts several worker copies (about 1 per
2 CPUs, up to 8) behind **one** ngrok address.

**In the web app:**
- Settings shows the same URL and secret as before, so nothing changes there.
- On the batch page, set **Rows processed at the same time** to the number `start.py`
  printed (3 × copies, at most 25).
- Keep the batch page open; in this mode the web app drives the work.

**Good to know:**
- **Keep the worker running until the batch is finished.** If the worker can't be
  reached, the web app still finishes each row, but without the worker's results (fewer
  contacts). Pause the batch before stopping the job.
- **Internet access:** compute nodes need outgoing internet. Test it with
  `salloc --time=0:10:00`, then `curl -sI https://www.google.com`. Some clusters don't
  allow it, or don't allow tunnels like ngrok. Ask their support if unsure.
- **Time limit:** SLURM stops the job at `--time`. Submit again, and the same URL comes back.
- **ngrok free plan limits:** it has monthly limits on requests and data. Check
  *dashboard.ngrok.com → Usage* during big runs.
- **Results:** they also stay on that machine in `recyc-worker/backups/`
  (`python3 start.py export` → CSV).

**Optional, for very large runs without a browser open:** the dedicated runner (section 2)
works without ngrok, but the machine then needs your `SUPABASE_SERVICE_ROLE_KEY` (full
database access), `batch-runner.mjs` and Node 20+. Only do this on a machine you control.

### Supercomputer details
- **Stopping:** `scancel --signal=TERM --batch <jobid>` stops gracefully. SLURM also does
  this by itself 5 minutes before the time limit.
- **Plain server without SLURM:** run `python3 start.py` inside `tmux` or
  `screen`.
- **Chromium does not start** (`error while loading shared libraries` in
  `logs/.../worker-8001.log`): use the Playwright container.
  ```bash
  apptainer exec docker://mcr.microsoft.com/playwright/python:v1.55.0-noble python3 start.py
  ```

**Machine size, as a guide:**

| Rows at the same time | CPUs | RAM |
|---|---|---|
| 5 | 4 | 8 GB |
| 10 | 8 | 16 GB |
| 20 | 16 | 32 GB |

**The real limit is usually the search engines.** All searches come from one IP address.
With 20+ companies searching at once, DuckDuckGo, Bing and Yahoo start showing
CAPTCHAs, and results get thinner. Start with 8–10, check the logs, then go higher.
`BRAVE_API_KEY`, `SERPER_API_KEY` or `GOOGLE_CSE_KEY` + `GOOGLE_CSE_CX` in `.env` help:
when one of them returns enough links, the free engines are not asked. With
`SERPER_API_KEY`, the Google Maps step also goes through Serper first. The batch form
has a "Serper.dev search" box to turn it off for one batch. A proxy
(`APIFY_PROXY_PASSWORD` or `PROXY_URL`) is also possible, see section 9. With all of
these empty, searching works as before. Put the keys in the worker's `.env` on each
PC, not in the web app.

## 7. Colab

Upload `start.py`, `main.py`, `worker_backup.py` and `requirements.txt` to `/content`,
plus `batch-runner.mjs` if you want the runner. Then run:

```python
from google.colab import drive, userdata
drive.mount('/content/drive')                     # optional: backups survive the session
import os
os.environ["NGROK_AUTHTOKEN"] = userdata.get("NGROK_AUTHTOKEN")   # key icon → add secrets
os.environ["WORKER_SECRET"] = userdata.get("WORKER_SECRET")
!python start.py
```

## 8. Logs

Logs are in `osint-worker/logs/<date>-<host>/`:

- `worker-8001.log`: what the worker did (MAPS / SEARCH / CRAWL lines).
- `runner-<day>.log`: rows started and finished, database state, and a status line every 30 s.
- `start.log`: startups and restarts.

The full per-record log of every batch is also in Supabase. Open the batch page and use
**Download logs (TXT)**.

## 9. Settings (all optional, in `.env`)

| Setting | Default | Meaning |
|---|---|---|
| `USE_RUNNER` | `auto` | `0` = web app mode only, `1` = runner required |
| `MAX_ROWS` | from CPUs | machine maximum of rows at the same time (runner) |
| `WORKER_PROCS` | automatic | copies of `main.py` behind one address (about 1 per 3 rows) |
| `BALANCER_PORT` | `8000` | local port of that one address (ngrok points here) |
| `MAX_BROWSER_PAGES` | `3` | browser pages per copy |
| `RUNNER_DB_LIMIT_MB` | `500` | your Supabase plan size; `0` = no check |
| `BACKUP_DIR` | `osint-worker/backups` | where backups go |
| `WORKER_EXTRAS` | `1` | `0` = exactly the previous extraction |
| `AUTO_INSTALL` | `1` | `0` = never pip-install or download Chromium |
| `HEADLESS` | `1` | `0` = show the browser |
| `BRAVE_API_KEY` | empty | Brave Search API key |
| `SERPER_API_KEY` | empty | serper.dev key (Google results and Google Maps places) |
| `GOOGLE_CSE_KEY` / `GOOGLE_CSE_CX` | empty | Google Programmable Search key and engine id |
| `APIFY_PROXY_PASSWORD` | empty | Apify Console → Proxy password; turns the Apify proxy on |
| `APIFY_PROXY_GROUPS` | empty | empty = datacenter IPs, `RESIDENTIAL` = home IPs (paid per GB) |
| `APIFY_PROXY_COUNTRY` | `CA` | country of the proxy IPs |
| `PROXY_URL` | empty | another provider instead of Apify: `http://user:pass@host:port` |
| `PROXY_SCOPE` | `search` | `search` = free search engine pages only, `pages` = also company sites, `all` = also the browser |

If the proxy refuses (wrong password, no credit) or cannot be reached, the worker
prints `[PROXY] proxy not working` and goes direct for 5 minutes. A paid search API
that this network cannot reach is tried once more through the proxy. The worker
prints one `[SETUP]` line at start with the APIs and proxy in use.

## Security

- `SUPABASE_SERVICE_ROLE_KEY` bypasses all access rules. Keep `.env` private. It is
  git-ignored. Never paste it into a shared notebook.
- If your ngrok token was ever shared, make a new one (ngrok dashboard → Authtoken →
  reset).
- Use a long random `WORKER_SECRET`, not a short word, in both `.env` and Settings.
- The worker copies listen on `127.0.0.1` only. Only ngrok exposes them.

## Endpoints (unchanged)

`GET /health`, `POST /render`, `POST /osint`, `POST /verify`, `POST /smtp/test`,
`POST /smtp/send`. All except `/health` need the header `x-worker-secret`.
