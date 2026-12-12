#!/usr/bin/env python3
"""
RECYC OSINT worker - ONE command to start everything (PC, server, supercomputer, Colab):

    python runner-apify/start.py

Put this in your .env (project folder) once:

    NGROK_AUTHTOKEN=...        your ngrok authtoken (dashboard.ngrok.com -> Your Authtoken)
    NGROK_DOMAIN=...           optional: your fixed ngrok domain (xxx.ngrok-free.dev)
    WORKER_SECRET=...          the same secret you type in the web app -> Settings

What it does (nothing else to install or type):
  1. installs what is missing (Python packages, Chromium, pyngrok);
  2. starts your worker (main.py, unchanged) - with a local backup of every
     result in backups/osint-results-<day>.jsonl;
  3. opens the ngrok tunnel and prints the URL + secret to paste in Settings;
  4. if .env also has SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY and Node.js 20+
     is installed, also starts the dedicated batch runner: batches then run
     on this machine even with the web app closed, several worker copies in
     parallel, database protected (eases off when Supabase is slow, stops new
     rows before it is full), every record + log also saved in backups/.

Other commands:
    python runner-apify/start.py --web-only    only worker + ngrok (like Colab before)
    python runner-apify/start.py export        backups/*.jsonl -> .csv (open in Excel)
    python runner-apify/start.py pack          zip for someone else (no database keys)
    python runner-apify/start.py pack full     zip for your own machine: runner + database keys + run.sh / run.bat

Ctrl-C = graceful stop: rows in progress finish, the rest go back to the queue.
Any setting below can be put in .env or exported as an environment variable.
"""

import importlib.util
import json
import math
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

# Never crash on a console that cannot print some character (Windows, old terminals).
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except Exception:
        pass

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent if (HERE.parent / "package.json").is_file() else HERE
ON_COLAB = "COLAB_RELEASE_TAG" in os.environ or "COLAB_GPU" in os.environ
IS_WINDOWS = os.name == "nt"


# ----------------------------------------------------------------- .env
def load_env_file(path: Path) -> None:
    """KEY=VALUE lines -> os.environ (real environment variables win)."""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        line = raw.strip()
        if line.startswith("export "):
            line = line[7:].strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key and value and key not in os.environ:
            os.environ[key] = value


for env_path in dict.fromkeys([ROOT / ".env", HERE / ".env", Path.cwd() / ".env"]):
    load_env_file(env_path)
if not os.environ.get("SUPABASE_URL") and os.environ.get("VITE_SUPABASE_URL"):
    os.environ["SUPABASE_URL"] = os.environ["VITE_SUPABASE_URL"]
if not os.environ.get("NGROK_AUTHTOKEN") and os.environ.get("NGROK_TOKEN"):
    os.environ["NGROK_AUTHTOKEN"] = os.environ["NGROK_TOKEN"]

# ----------------------------------------------------------------- settings
SETTINGS = {
    "USE_RUNNER": "auto",          # auto: runner when the service key + Node 20 are there; 0: never; 1: required
    "MAX_ROWS": "",                # machine limit of rows at the same time (empty = from CPU count)
    "WORKER_PROCS": "",            # copies of main.py (empty = automatic, about 1 per 3 rows)
    "MAX_BROWSER_PAGES": "3",      # read by main.py (per copy)
    "OSINT_TIMEOUT_SECONDS": "150",  # read by main.py
    "HEADLESS": "1",               # read by main.py
    "WORKER_EXTRAS": "1",          # read by main.py: 0 = exactly the previous extraction
    "WORKER_PORT": "8101",         # first worker copy port (8101, 8102, ...) - not the normal worker's 8001
    "BALANCER_PORT": "8100",       # one address for all copies; ngrok points here - not the normal worker's 8000
    "RUNNER_PROXY_PORT": "8200",   # the runner's own local port (the normal runner uses 8100)
    "WORKER_FILE": "",             # default: main.py next to this file
    "RUNNER_FILE": "",             # default: batch-runner.mjs next to this file
    "BACKUP_DIR": "",              # default: runner-apify/backups (Colab: Google Drive if mounted)
    "AUTO_INSTALL": "1",           # 0: do not pip-install / download Chromium
    "SHOW_WORKER_LOGS": "1",       # 1: worker lines (MAPS / SEARCH / CRAWL ...) also on screen, like Colab
    "NGROK_AUTHTOKEN": "",
    "NGROK_DOMAIN": "",
    "RUNNER_LABEL": "",            # name shown in the web app (default: host name + " (Apify)")
    "RUNNER_USER_EMAIL": "",       # optional: your web app login - the runner then takes only your batches
    "RUNNER_TOTAL_ROWS_LIMIT": "120",  # all runners on the same database together: rows at once
    "RUNNER_DRAIN_SECONDS": "240",  # time given to rows in progress when stopping
    "RUNNER_EXIT_WHEN_IDLE_MINUTES": "0",  # >0: stop by itself when nothing is left to do
    "RUNNER_DB_LIMIT_MB": "500",   # Supabase plan size; new rows stop at 95 % (0 = no check)
}
cfg = {k: (os.environ.get(k) or v).strip() for k, v in SETTINGS.items()}
cfg["NGROK_DOMAIN"] = cfg["NGROK_DOMAIN"].replace("https://", "").replace("http://", "").strip("/")
ARGS = [a.lower() for a in sys.argv[1:]]

STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
HOST = socket.gethostname().split(".")[0]
JOB_TAG = os.environ.get("SLURM_JOB_ID") or HOST


def default_backup_dir() -> Path:
    if cfg["BACKUP_DIR"]:
        return Path(cfg["BACKUP_DIR"]).expanduser().resolve()
    drive = Path("/content/drive/MyDrive")
    if ON_COLAB and drive.is_dir():
        return drive / "recyc-backups"  # survives the Colab session
    return HERE / "backups"


BACKUP_DIR = default_backup_dir()


# ----------------------------------------------------------------- export command
def export_csv() -> None:
    """backups/osint-results-*.jsonl -> .csv next to them (one row per company)."""
    import csv

    files = sorted(BACKUP_DIR.glob("osint-results-*.jsonl"))
    if not files:
        print(f"No osint-results-*.jsonl in {BACKUP_DIR}")
        return
    cols = ["called_at", "company", "neq", "city", "http_status", "website", "emails", "trusted_emails",
            "phones", "people", "address", "linkedin", "facebook"]
    for f in files:
        out = f.with_suffix(".csv")
        n = 0
        with open(f, encoding="utf-8", errors="replace") as src, open(out, "w", newline="", encoding="utf-8-sig") as dst:
            w = csv.writer(dst)
            w.writerow(cols)
            for line in src:
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if rec.get("endpoint") != "/osint":
                    continue
                req = rec.get("request") if isinstance(rec.get("request"), dict) else {}
                res = rec.get("result") if isinstance(rec.get("result"), dict) else {}
                people = "; ".join(
                    " - ".join(str(p.get(k)) for k in ("name", "title", "email", "phone") if p.get(k))
                    for p in res.get("people") or [] if isinstance(p, dict)
                )
                w.writerow([
                    rec.get("called_at"), req.get("company") or req.get("company_name"), req.get("neq"),
                    req.get("city"), rec.get("http_status"), res.get("domain"),
                    "; ".join(res.get("emails") or []), "; ".join(res.get("trusted_emails") or []),
                    "; ".join(res.get("phones") or []), people, res.get("address"),
                    res.get("linkedin"), res.get("facebook"),
                ])
                n += 1
        print(f"{out}  ({n} companies)")
    print(f"Batch contacts + logs saved by the runner are in {BACKUP_DIR / 'batches'} (already CSV / text).")


if "export" in ARGS:
    export_csv()
    sys.exit(0)


# ----------------------------------------------------------------- pack command
SHARE_FILES = ["start.py", "main.py", "worker_backup.py", "requirements.txt", "README.md", "start.sbatch"]
SHARE_KEYS = ["NGROK_AUTHTOKEN", "NGROK_DOMAIN", "WORKER_SECRET",
              "BRAVE_API_KEY", "GOOGLE_CSE_KEY", "GOOGLE_CSE_CX", "SEARXNG_URL",
              "SERPER_API_KEY", "APIFY_PROXY_PASSWORD", "APIFY_PROXY_GROUPS", "APIFY_PROXY_COUNTRY",
              "PROXY_URL", "PROXY_SCOPE",
              "APIFY_TOKEN", "APIFY_SEARCH", "APIFY_SEARCH_ACTOR", "APIFY_MAX_SEARCHES", "APIFY_ROTATE",
              "APIFY_KEEP_SERPER", "APIFY_PROXY_SCOPE"]  # never the Supabase keys


RUN_SH = r"""#!/usr/bin/env bash
# RECYC worker: one command.
#   bash run.sh          on a SLURM cluster: sets up, then submits the job
#                        anywhere else: sets up, then runs here
#   bash run.sh here     run on this machine, no SLURM
#   bash run.sh log      follow the output of the running job
#   bash run.sh stop     stop it (rows in progress finish first)
# Optional: ACCOUNT=def-xyz TIME=48:00:00 bash run.sh
set -e
cd "$(dirname "$0")"
MODE="${1:-auto}"

if [ "$MODE" = "log" ]; then
  f=$(ls -t recyc-*.out 2>/dev/null | head -1)
  [ -n "$f" ] || { echo "no job output yet"; exit 1; }
  exec tail -f "$f"
fi
if [ "$MODE" = "stop" ]; then
  if command -v scancel >/dev/null 2>&1; then
    scancel --signal=TERM --batch --name=recyc-osint --me && echo "stop sent"
  else
    pkill -INT -f "python.* start.py" && echo "stop sent" || echo "not running"
  fi
  exit 0
fi

# python 3.10 - 3.12 (cluster modules first)
module load python/3.11 >/dev/null 2>&1 || module load python >/dev/null 2>&1 || true
PY=""
for p in python3.12 python3.11 python3.10 python3; do
  if command -v $p >/dev/null 2>&1 && $p -c 'import sys; exit(0 if (3,10) <= sys.version_info[:2] <= (3,12) else 1)' 2>/dev/null; then
    PY=$p; break
  fi
done
[ -n "$PY" ] || { echo "Python 3.10, 3.11 or 3.12 is needed (try: module avail python)"; exit 1; }

# node 20+ for the runner: cluster module, or a private copy in ./node
module load nodejs >/dev/null 2>&1 || true
[ -x node/bin/node ] && export PATH="$PWD/node/bin:$PATH"
NODE_OK=$(node -e 'console.log(+process.versions.node.split(".")[0] >= 20 ? 1 : 0)' 2>/dev/null || echo 0)
if [ "$NODE_OK" != "1" ]; then
  case "$(uname -m)" in aarch64|arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
  echo "getting Node.js 20 ..."
  curl -fsSL "https://nodejs.org/dist/v20.18.0/node-v20.18.0-linux-$ARCH.tar.xz" -o node.tar.xz
  mkdir -p node && tar xf node.tar.xz -C node --strip-components=1 && rm -f node.tar.xz
  export PATH="$PWD/node/bin:$PATH"
fi

# python packages + chromium (only the first time)
if [ ! -f .venv/.ready ]; then
  echo "installing python packages and chromium (first time only, a few minutes) ..."
  $PY -m venv .venv
  .venv/bin/python -m pip install -q --upgrade pip
  .venv/bin/python -m pip install -q -r requirements.txt
  .venv/bin/python -m playwright install chromium
  touch .venv/.ready
fi
source .venv/bin/activate

if [ "$MODE" = "auto" ] && [ -z "$SLURM_JOB_ID" ] && command -v sbatch >/dev/null 2>&1; then
  EXTRA=""
  [ -n "$ACCOUNT" ] && EXTRA="$EXTRA --account=$ACCOUNT"
  [ -n "$TIME" ] && EXTRA="$EXTRA --time=$TIME"
  sbatch $EXTRA job.sbatch
  echo "submitted. watch it with:  bash run.sh log"
  exit 0
fi

exec python start.py
"""

RUN_BAT = r"""@echo off
rem RECYC worker on Windows: double-click this file, or in a terminal:
rem   run.bat          set up (first time only), then start
rem   run.bat setup    only set up
rem Stop with Ctrl-C: rows in progress finish first.
setlocal
cd /d "%~dp0"

set PY=
for %%v in (3.12 3.11 3.10) do (
  if not defined PY ( py -%%v -c "import sys" >nul 2>&1 && set "PY=py -%%v" )
)
if not defined PY (
  python -c "import sys; exit(0 if (3,10) <= sys.version_info[:2] <= (3,12) else 1)" >nul 2>&1 && set "PY=python"
)
if not defined PY (
  echo Python 3.10, 3.11 or 3.12 is needed: https://www.python.org/downloads/
  pause
  exit /b 1
)

node -e "process.exit(+process.versions.node.split('.')[0] >= 20 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo Node.js 20 or newer was not found: the dedicated runner stays off, batches run from the web app.
  echo Install the LTS version from https://nodejs.org and start again to use the runner.
)

if not exist ".venv\.ready" (
  echo Installing Python packages and Chromium, first time only, a few minutes ...
  %PY% -m venv .venv || goto :failed
  ".venv\Scripts\python" -m pip install -q --upgrade pip
  ".venv\Scripts\python" -m pip install -q -r requirements.txt || goto :failed
  ".venv\Scripts\python" -m playwright install chromium || goto :failed
  echo ok> ".venv\.ready"
)
if /i "%~1"=="setup" (
  echo Setup done.
  exit /b 0
)

".venv\Scripts\python" start.py %*
pause
exit /b 0

:failed
echo Setup failed, see the messages above.
pause
exit /b 1
"""

JOB_SBATCH = """#!/bin/bash
#SBATCH --job-name=recyc-osint
#SBATCH --time=24:00:00
#SBATCH --cpus-per-task=16
#SBATCH --mem=32G
#SBATCH --output=recyc-%j.out
#SBATCH --signal=B:TERM@300
cd "${SLURM_SUBMIT_DIR:-$(pwd)}"
exec bash run.sh here
"""


def make_pack() -> None:
    """recyc-worker.zip: everything another person needs to run the worker (no database keys).
    'pack full' -> recyc-runner.zip for your own server: also the runner, the database keys and run.sh."""
    import zipfile

    full = "full" in ARGS
    # 'pack full others': the same runner pack for other people's PCs - their own ngrok token/domain go in
    for_others = full and "others" in ARGS
    out = HERE / ("recyc-runner-apify-others.zip" if for_others else "recyc-runner-apify.zip" if full
                  else "recyc-worker-apify.zip")
    files = SHARE_FILES + (["batch-runner.mjs"] if full else [])
    missing = [f for f in files if not (HERE / f).is_file()]
    if missing:
        sys.exit(f"cannot pack, missing: {', '.join(missing)}"
                 + ("  (npm run build:runner makes batch-runner.mjs)" if "batch-runner.mjs" in missing else ""))
    if full and not (os.environ.get("SUPABASE_URL") and os.environ.get("SUPABASE_SERVICE_ROLE_KEY")):
        sys.exit("pack full needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in your .env")
    env_lines = ["# RECYC OSINT worker settings. Keep this file private.",
                 "# Start:  python3 start.py      (or on SLURM:  sbatch start.sbatch)"]
    for k in SHARE_KEYS:
        v = os.environ.get(k, "")
        if for_others and k in ("NGROK_AUTHTOKEN", "NGROK_DOMAIN"):
            env_lines.append(f"# {k}: put YOUR OWN here (dashboard.ngrok.com), then paste the printed URL in"
                             f" the web app -> Settings -> OSINT worker" if k == "NGROK_AUTHTOKEN" else
                             f"# {k}: your own fixed ngrok domain, or leave empty")
            env_lines.append(f"{k}=")
            continue
        if v or k in SHARE_KEYS[:3]:
            env_lines.append(f"{k}={v}")
    if full:
        env_lines.append("# database access for the dedicated runner - this file must stay private")
        env_lines.append(f"SUPABASE_URL={os.environ.get('SUPABASE_URL', '')}")
        env_lines.append(f"SUPABASE_SERVICE_ROLE_KEY={os.environ.get('SUPABASE_SERVICE_ROLE_KEY', '')}")
        env_lines.append("# your web app login e-mail: the runner then takes only your batches (empty = everyone")
        env_lines.append("# who has no worker URL of their own in Settings)")
        env_lines.append(f"RUNNER_USER_EMAIL={'' if for_others else os.environ.get('RUNNER_USER_EMAIL', '')}")
        env_lines.append("# all runners on this database together run at most this many rows at once")
        env_lines.append(f"RUNNER_TOTAL_ROWS_LIMIT={os.environ.get('RUNNER_TOTAL_ROWS_LIMIT', '120')}")
    env_lines.append("# Optional: WORKER_PROCS=8  MAX_BROWSER_PAGES=3")
    folder = "recyc-runner-apify" if full else "recyc-worker-apify"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        def add(name: str, text: str, mode: int) -> None:
            info = zipfile.ZipInfo(f"{folder}/{name}", date_time=time.localtime()[:6])
            info.create_system = 3  # unix, so unzip keeps the permissions
            info.external_attr = (0o100000 | mode) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            text = text.replace("\r\n", "\n")  # Linux line endings
            if name.endswith(".bat"):
                text = text.replace("\n", "\r\n")  # Windows wants CRLF here
            zf.writestr(info, text)

        for f in files:
            text = (HERE / f).read_text(encoding="utf-8")
            add(f, text, 0o755 if f in ("start.py", "start.sbatch") else 0o644)
        if full:
            add("run.sh", RUN_SH, 0o755)
            add("job.sbatch", JOB_SBATCH, 0o755)
            add("run.bat", RUN_BAT, 0o644)
        add(".env", "\n".join(env_lines) + "\n", 0o600)
    print(f"Created {out}")
    if full:
        print("Contains the worker, batch-runner.mjs, run.sh and a .env WITH your database keys.")
        if for_others:
            print("For another person's PC: they put their own NGROK_AUTHTOKEN in .env, start it, and paste the")
            print("printed worker URL + secret in THEIR web app Settings -> OSINT worker. Their runner then takes their batches.")
        print("Copy it only to a machine you control. There:  unzip recyc-runner-apify.zip && cd recyc-runner-apify && bash run.sh")
        print("On Windows: extract it to its own folder and double-click run.bat")
        return
    print("Contains: " + ", ".join(SHARE_FILES) + ", .env (" +
          ", ".join(k for k in SHARE_KEYS if os.environ.get(k)) + ") - NO database keys.")
    if not os.environ.get("NGROK_AUTHTOKEN"):
        print("WARNING: NGROK_AUTHTOKEN is empty in your .env - fill it in and run pack again.")
    if not os.environ.get("WORKER_SECRET"):
        print("WARNING: WORKER_SECRET is empty - the worker will use the default 'shah'. Set a long one.")
    print("Send this file privately (it holds your ngrok token and worker secret).")


if "pack" in ARGS:
    make_pack()
    sys.exit(0)

# ----------------------------------------------------------------- logging
LOG_DIR = Path(os.environ.get("RUNNER_LOG_DIR") or (HERE / "logs" / f"{STAMP}-{JOB_TAG}"))
LOG_DIR.mkdir(parents=True, exist_ok=True)
BACKUP_DIR.mkdir(parents=True, exist_ok=True)


def say(msg: str) -> None:
    line = f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} [start] {msg}"
    print(line, flush=True)
    with open(LOG_DIR / "start.log", "a", encoding="utf-8") as f:
        f.write(line + "\n")


def fail(msg: str, code: int = 2) -> None:
    say("ERROR: " + msg)
    sys.exit(code)


def first_existing(*paths):
    for p in paths:
        if p and Path(p).is_file():
            return Path(p).resolve()
    return None


worker_file = first_existing(cfg["WORKER_FILE"] or None, HERE / "main.py", Path.cwd() / "main.py")
if not worker_file:
    fail(f"main.py not found next to {Path(__file__).name}")
runner_file = first_existing(cfg["RUNNER_FILE"] or None, HERE / "batch-runner.mjs", Path.cwd() / "batch-runner.mjs")


# ----------------------------------------------------------------- installs
def pip_install(*args: str) -> bool:
    say(f"installing: {' '.join(args)}")
    r = subprocess.run([sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "-q", *args])
    return r.returncode == 0


def ensure_installed() -> None:
    needed = {"fastapi": "fastapi", "uvicorn": "uvicorn", "playwright": "playwright", "httpx": "httpx",
              "bs4": "beautifulsoup4", "dns": "dnspython", "pydantic": "pydantic", "html2text": "html2text",
              "playwright_stealth": "playwright-stealth"}
    missing = [pkg for mod, pkg in needed.items() if importlib.util.find_spec(mod) is None]
    if missing:
        req = worker_file.parent / "requirements.txt"
        if not (req.is_file() and pip_install("-r", str(req))):
            pip_install(*missing)
    if cfg["NGROK_AUTHTOKEN"] and importlib.util.find_spec("pyngrok") is None:
        pip_install("pyngrok")

    check = ("from playwright.sync_api import sync_playwright\nimport os,sys\n"
             "p=sync_playwright().start()\nok=os.path.exists(p.chromium.executable_path)\np.stop()\n"
             "sys.exit(0 if ok else 1)")
    if subprocess.run([sys.executable, "-c", check], capture_output=True).returncode != 0:
        say("downloading Chromium for the worker (one time, ~150 MB)...")
        cmd = [sys.executable, "-m", "playwright", "install", "chromium"]
        if sys.platform.startswith("linux") and hasattr(os, "geteuid") and os.geteuid() == 0:
            cmd.append("--with-deps")  # Colab / containers: also the system libraries
        if subprocess.run(cmd).returncode != 0:
            say("WARNING: Chromium download failed - the worker still runs, but pages that need a browser "
                "are skipped. Try: python -m playwright install chromium")


if cfg["AUTO_INSTALL"] != "0":
    ensure_installed()


# ----------------------------------------------------------------- mode + size
def node_major():
    node = shutil.which("node")
    if not node:
        return 0, ""
    try:
        v = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=15).stdout.strip()
        return int(v.lstrip("v").split(".")[0]), v
    except Exception:
        return 0, ""


def total_memory_gb() -> float:
    try:
        if IS_WINDOWS:
            import ctypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("sullAvailExtendedVirtual", ctypes.c_ulonglong)]
            st = MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st))
            total = st.ullTotalPhys
        else:
            total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        slurm_mb = os.environ.get("SLURM_MEM_PER_NODE")
        if slurm_mb and slurm_mb.isdigit():
            total = min(total, int(slurm_mb) * 1024 * 1024)
        return total / 1024 ** 3
    except Exception:
        return 8.0


CPUS = int(os.environ.get("SLURM_CPUS_PER_TASK") or os.cpu_count() or 2)
MEM_GB = total_memory_gb()

runner_problems = []
if cfg["USE_RUNNER"] == "0" or "--web-only" in ARGS:
    runner_problems.append("web-only mode chosen")
else:
    if not os.environ.get("SUPABASE_URL") or not os.environ.get("SUPABASE_SERVICE_ROLE_KEY"):
        runner_problems.append("no Supabase keys in .env (normal for a shared worker)")
    elif not runner_file:
        runner_problems.append(f"{HERE.name}/batch-runner.mjs missing (build it on your PC: npm run build:runner)")
    NODE_MAJOR, NODE_V = node_major()
    if not runner_problems and NODE_MAJOR < 20:
        runner_problems.append(f"Node.js 20+ not found ({NODE_V or 'none'}; on a cluster: module load nodejs)")
use_runner = not runner_problems
if cfg["USE_RUNNER"] == "1" and not use_runner:
    fail("USE_RUNNER=1 but: " + "; ".join(runner_problems))

# each worker copy (with its Chromium) needs ~1.5 GB RAM and handles ~3 rows well
procs_fit = max(1, min(max(1, CPUS - 1), int(MEM_GB // 1.5)))
if use_runner:
    MAX_ROWS = int(cfg["MAX_ROWS"] or max(3, min(20, CPUS * 2, procs_fit * 3)))
    WORKER_PROCS = int(cfg["WORKER_PROCS"] or max(1, min(math.ceil(MAX_ROWS / 3), procs_fit)))
else:
    # Web app mode: the web app sends up to 25 rows at once to ONE address (ngrok);
    # the built-in balancer below spreads them over these copies.
    MAX_ROWS = 0
    WORKER_PROCS = int(cfg["WORKER_PROCS"] or min(procs_fit, 8))
WORKER_PROCS = max(1, WORKER_PROCS)
BASE_PORT = int(cfg["WORKER_PORT"])
BALANCER_PORT = int(cfg["BALANCER_PORT"])
ports = [BASE_PORT + i for i in range(WORKER_PROCS)]

say(f"Host {HOST} | {CPUS} CPU | {MEM_GB:.0f} GB RAM | worker {worker_file}")
say(f"Logs    -> {LOG_DIR}")
say(f"Backups -> {BACKUP_DIR}  (every result found is saved here first)")

# ----------------------------------------------------------------- workers
child_env = dict(os.environ)
child_env.update({
    "PYTHONUNBUFFERED": "1",
    "PYTHONIOENCODING": "utf-8",
    "HEADLESS": cfg["HEADLESS"],
    "MAX_BROWSER_PAGES": cfg["MAX_BROWSER_PAGES"],
    "OSINT_TIMEOUT_SECONDS": cfg["OSINT_TIMEOUT_SECONDS"],
    "WORKER_EXTRAS": cfg["WORKER_EXTRAS"],
    "WORKER_MODULE": worker_file.stem,
    "BACKUP_DIR": str(BACKUP_DIR),
    "RECYC_LAUNCHER_PID": str(os.getpid()),  # workers stop by themselves if start.py is killed
    "PYTHONPATH": os.pathsep.join([str(HERE)] + ([os.environ["PYTHONPATH"]] if os.environ.get("PYTHONPATH") else [])),
})
with_backup = (HERE / "worker_backup.py").is_file() or (worker_file.parent / "worker_backup.py").is_file()
APP = "worker_backup:app" if with_backup else f"{worker_file.stem}:app"
if not with_backup:
    say("WARNING: worker_backup.py not found next to start.py - results are NOT backed up locally")

workers: dict = {}
stopping = threading.Event()
# Children get their own process group: a Ctrl-C reaches only this script,
# which then stops the runner gracefully instead of killing rows mid-way.
DETACH = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if IS_WINDOWS else {"start_new_session": True})


_print_lock = threading.Lock()


def _pump_worker_output(port: int, proc: subprocess.Popen, log) -> None:
    """Worker output -> its log file, and (SHOW_WORKER_LOGS=1) to the screen with the copy's port."""
    show = cfg["SHOW_WORKER_LOGS"] != "0"
    noisy = ('"GET /health', '"GET / HTTP')  # health checks every 30 s: file only
    for line in iter(proc.stdout.readline, ""):
        log.write(line)
        log.flush()
        if show and line.strip() and not any(n in line for n in noisy):
            with _print_lock:
                print(f"[:{port}] {line.rstrip()}", flush=True)
    log.close()


def start_worker(port: int) -> None:
    log = open(LOG_DIR / f"worker-{port}.log", "a", encoding="utf-8")
    workers[port] = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", APP, "--host", "127.0.0.1", "--port", str(port),
         "--log-level", "info", "--timeout-keep-alive", "75"],
        cwd=str(worker_file.parent), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=child_env,
        text=True, encoding="utf-8", errors="replace", bufsize=1, **DETACH,
    )
    threading.Thread(target=_pump_worker_output, args=(port, workers[port], log), daemon=True).start()
    say(f"worker :{port} starting (pid {workers[port].pid}) -> {LOG_DIR / f'worker-{port}.log'}")


def healthy(port: int, timeout: float = 3) -> bool:
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=timeout)
        return True
    except Exception:
        return False


for port in ports:
    if healthy(port, 1):
        fail(f"port {port} is already in use (another worker still running?). Stop it, or set WORKER_PORT=...")
for port in ports:
    start_worker(port)
    time.sleep(1)  # stagger Chromium start-ups
for port in ports:
    for _ in range(120):
        if healthy(port) or workers[port].poll() is not None:
            break
        time.sleep(1)
    if workers[port].poll() is not None:
        tail = (LOG_DIR / f"worker-{port}.log").read_text(encoding="utf-8", errors="replace")[-1500:]
        say(f"worker :{port} could not start. Last lines of its log:\n{tail}")
        if port == BASE_PORT:
            fail("the worker does not start - see the lines above")
    elif healthy(port):
        say(f"worker :{port} ready")
    else:
        say(f"WARNING: worker :{port} not ready after 120 s (see worker-{port}.log)")


def watchdog() -> None:
    """Restart a worker copy that died (Chromium crash, out of memory, ...)."""
    while not stopping.wait(30):
        for port in ports:
            if workers[port].poll() is not None and not stopping.is_set():
                say(f"worker :{port} stopped (code {workers[port].returncode}) - restarting")
                start_worker(port)


threading.Thread(target=watchdog, daemon=True).start()

# ----------------------------------------------------------------- balancer
# One local address for all worker copies: each call goes to the least busy
# copy; a copy that is down (restarting) is skipped. ngrok points here, so the
# web app's "rows at the same time" are spread over the whole machine.
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_SKIP_HEADERS = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers",
                 "transfer-encoding", "upgrade", "host", "content-length", "server", "date"}
_backends = [{"port": p, "active": 0, "down_until": 0.0} for p in ports]
_backends_lock = threading.Lock()
_traffic_lock = threading.Lock()


def _pick_backend(tried: set):
    with _backends_lock:
        now = time.time()
        candidates = [b for b in _backends if b["port"] not in tried]
        if not candidates:
            return None
        up = [b for b in candidates if b["down_until"] <= now] or candidates
        best = min(up, key=lambda b: b["active"])
        best["active"] += 1
        return best


def _traffic(line: str) -> None:
    try:
        with _traffic_lock, open(LOG_DIR / "balancer.log", "a", encoding="utf-8") as f:
            f.write(f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} {line}\n")
    except Exception:
        pass


class Balancer(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 900  # idle keep-alive connections are closed after this

    def log_message(self, *_args) -> None:  # traffic goes to balancer.log instead
        pass

    def _reply(self, status: int, data: bytes, headers) -> None:
        try:
            self.send_response(status)
            for k, v in headers:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
        except Exception:
            self.close_connection = True  # caller went away (timeout on the web app side)

    def _forward(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items() if k.lower() not in _SKIP_HEADERS}
        tried: set = set()
        while True:
            b = _pick_backend(tried)
            if b is None:
                self._reply(502, b'{"ok": false, "error": "no OSINT worker copy available"}',
                            [("Content-Type", "application/json")])
                _traffic(f"{self.command} {self.path} -> none available 502")
                return
            tried.add(b["port"])
            started = time.time()
            try:
                conn = http.client.HTTPConnection("127.0.0.1", b["port"], timeout=600)
                try:
                    conn.connect()
                except OSError:
                    b["down_until"] = time.time() + 15  # restarting: try another copy
                    continue
                conn.request(self.command, self.path, body=body, headers=headers)
                resp = conn.getresponse()
                data = resp.read()
                out_headers = [(k, v) for k, v in resp.getheaders() if k.lower() not in _SKIP_HEADERS]
                conn.close()
                self._reply(resp.status, data, out_headers)
                _traffic(f"{self.command} {self.path} -> :{b['port']} {resp.status} {time.time() - started:.1f}s")
                return
            except Exception as e:
                self._reply(502, json.dumps({"ok": False, "error": f"worker :{b['port']} failed: {e}"}).encode(),
                            [("Content-Type", "application/json")])
                _traffic(f"{self.command} {self.path} -> :{b['port']} ERROR {e}")
                return
            finally:
                with _backends_lock:
                    b["active"] -= 1

    do_GET = do_POST = do_PUT = do_DELETE = do_OPTIONS = do_HEAD = _forward


public_port = BASE_PORT
if WORKER_PROCS > 1:
    try:
        balancer = ThreadingHTTPServer(("127.0.0.1", BALANCER_PORT), Balancer)
        balancer.daemon_threads = True
        threading.Thread(target=balancer.serve_forever, daemon=True).start()
        public_port = BALANCER_PORT
        say(f"balancer :{BALANCER_PORT} -> {WORKER_PROCS} worker copies (least busy first) -> balancer.log")
    except OSError as e:
        say(f"WARNING: balancer port {BALANCER_PORT} not free ({e}); the web app will use only worker :{BASE_PORT}. "
            "Set BALANCER_PORT=... in .env")

# ----------------------------------------------------------------- ngrok
secret_shown = os.environ.get("WORKER_SECRET") or "shah (main.py default - set WORKER_SECRET in .env!)"
public_url = None


def open_tunnel(port: int) -> str:
    """Open the ngrok tunnel; works with old (domain=) and new (url=, pyngrok 9+) ngrok versions."""
    from pyngrok import conf, ngrok

    pc = conf.get_default()
    pc.auth_token = cfg["NGROK_AUTHTOKEN"]
    domain = cfg["NGROK_DOMAIN"]
    if not domain:
        return ngrok.connect(str(port), "http").public_url
    forms = [{"domain": domain}, {"url": f"https://{domain}"}, {"hostname": domain}]
    if str(getattr(pc, "config_version", "")) == "3":
        forms.insert(0, forms.pop(1))  # endpoints API: the address goes in "url"
    last_error = None
    for options in forms:
        try:
            return ngrok.connect(str(port), "http", **options).public_url
        except Exception as e:
            last_error = e
            text = str(e).lower()
            if not ("not found in type" in text or ("invalid" in text and "configuration" in text)
                    or "unknown field" in text):
                raise  # a real problem (token, address in use...), not the option format
    raise last_error or RuntimeError("ngrok could not be started")


if cfg["NGROK_AUTHTOKEN"]:
    try:
        public_url = open_tunnel(public_port).replace("http://", "https://")
    except Exception as e:
        msg = str(e)
        hint = ""
        if "334" in msg or "already online" in msg:
            hint = " -> this ngrok address is already in use: stop the other worker (Colab / another PC) first."
        elif "authentication" in msg.lower() or "authtoken" in msg.lower():
            hint = " -> NGROK_AUTHTOKEN is wrong: copy it again from dashboard.ngrok.com."
        say("!" * 64)
        say(f"ngrok did NOT start - the web app cannot reach this worker: {msg[:300]}{hint}")
        say("!" * 64)
elif not ON_COLAB:
    say("no NGROK_AUTHTOKEN in .env - the web app cannot reach this worker"
        + (" (fine: the runner below works without it)" if use_runner else ""))

if public_url:
    say("=" * 64)
    say("Web app -> Settings -> OSINT worker:")
    say(f"   Worker URL    : {public_url}")
    say(f"   Worker secret : {secret_shown}")
    say("   then click 'Test connection'.")
    say("=" * 64)

# ----------------------------------------------------------------- runner
runner = None


def on_stop(signum, _frame) -> None:
    first = not stopping.is_set()
    stopping.set()
    if first and runner and runner.poll() is None:
        say("stop requested - rows in progress finish, the rest go back to the queue "
            f"(up to {cfg['RUNNER_DRAIN_SECONDS']} s). Press Ctrl-C again to stop right away.")
    elif first:
        say("stopping...")
    else:
        stop_children(force=True)
        os._exit(130)
    if runner and runner.poll() is None:
        try:
            runner.send_signal(signal.CTRL_BREAK_EVENT if IS_WINDOWS else signal.SIGTERM)
        except Exception:
            pass


def stop_children(force: bool = False) -> None:
    procs = [p for p in workers.values() if p.poll() is None]
    if runner and runner.poll() is None and force:
        procs.append(runner)
    for p in procs:
        try:
            p.kill() if force else p.terminate()
        except Exception:
            pass
    deadline = time.time() + 10
    for p in procs:
        try:
            p.wait(timeout=max(0.1, deadline - time.time()))
        except subprocess.TimeoutExpired:
            p.kill()


signal.signal(signal.SIGINT, on_stop)
signal.signal(signal.SIGTERM, on_stop)
for name in ("SIGHUP", "SIGBREAK"):
    if hasattr(signal, name):
        signal.signal(getattr(signal, name), on_stop)

if use_runner:
    say(f"Dedicated runner ON: up to {MAX_ROWS} rows at the same time on this machine, "
        f"{WORKER_PROCS} worker copies x {cfg['MAX_BROWSER_PAGES']} browser pages. "
        "Choose the number per batch in the web app (batch page -> Rows processed at the same time).")
    runner_env = dict(child_env)
    runner_env.update({
        "RUNNER_WORKER_URLS": ",".join(f"http://127.0.0.1:{p}" for p in ports),
        "RUNNER_WORKER_SECRET": os.environ.get("WORKER_SECRET", "shah"),
        "RUNNER_MAX_CONCURRENCY": str(MAX_ROWS),
        "RUNNER_LOG_DIR": str(LOG_DIR),
        "RUNNER_BACKUP_DIR": str(BACKUP_DIR),
        "RUNNER_DB_LIMIT_MB": cfg["RUNNER_DB_LIMIT_MB"],
        "RUNNER_PROXY_PORT": cfg["RUNNER_PROXY_PORT"],
        "RUNNER_LABEL": cfg["RUNNER_LABEL"] or (f"{HOST} (Apify, SLURM {os.environ['SLURM_JOB_ID']})"
                                                 if os.environ.get("SLURM_JOB_ID") else f"{HOST} (Apify)"),
        "RUNNER_DRAIN_SECONDS": cfg["RUNNER_DRAIN_SECONDS"],
        "RUNNER_EXIT_WHEN_IDLE_MINUTES": cfg["RUNNER_EXIT_WHEN_IDLE_MINUTES"],
        "RUNNER_PUBLIC_URL": public_url or "",
    })
    restarts = 0
    while not stopping.is_set():
        runner = subprocess.Popen(["node", str(runner_file)], env=runner_env, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
                                  bufsize=1, **DETACH)
        say(f"runner started (pid {runner.pid})")
        for line in iter(runner.stdout.readline, ""):
            print(line, end="", flush=True)
        code = runner.wait()
        say(f"runner exited (code {code})")
        # 0 = normal stop, 2 = configuration problem, 3 = Supabase unreachable at start
        if stopping.is_set() or code == 0:
            break
        if code in (2, 3) or restarts >= 20:
            say("the runner cannot continue (see the lines above). The worker keeps running for the web app "
                "(web app mode: keep a batch page open). Ctrl-C to stop.")
            break
        restarts += 1
        say(f"restarting the runner in 15 s ({restarts}/20); rows it was working on are recovered automatically")
        stopping.wait(15)
else:
    say("Web app mode (" + "; ".join(runner_problems) + "): rows are processed while a batch page is open "
        "in the web app, through the ngrok URL above - like Colab.")
    say(f"{WORKER_PROCS} worker copies x {cfg['MAX_BROWSER_PAGES']} browser pages: on the batch page choose "
        f"'Rows processed at the same time' = {min(25, WORKER_PROCS * 3)}. "
        "Keep this running until the batch is finished (pause the batch before stopping it).")

# Keep the worker (and ngrok) running for the web app until Ctrl-C.
if not stopping.is_set():
    say("worker running - Ctrl-C to stop.")
    while not stopping.wait(1):
        pass

stop_children()
try:
    if public_url:
        from pyngrok import ngrok

        ngrok.kill()
except Exception:
    pass
say(f"all stopped. Logs: {LOG_DIR} | Backups: {BACKUP_DIR}")
