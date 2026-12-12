#!/bin/bash
# RECYC OSINT worker on a SLURM supercomputer.
#   1. edit the #SBATCH lines below (account, time, CPUs, memory)
#   2. in the folder with start.py:   sbatch start.sbatch
#   3. watch it:                       tail -f recyc-<jobid>.out
#SBATCH --job-name=recyc-osint
#SBATCH --account=CHANGE-ME
#SBATCH --time=24:00:00
#SBATCH --cpus-per-task=16
#SBATCH --mem=32G
#SBATCH --output=recyc-%j.out
#SBATCH --signal=B:TERM@300
# --signal: 5 min before the time limit SLURM asks for a graceful stop.

set -eo pipefail
cd "${SLURM_SUBMIT_DIR:-$(pwd)}"
if [ -f osint-worker/start.py ]; then DIR=osint-worker; else DIR=.; fi

# Module names differ per cluster: see `module avail python`.
module load python/3.11 2>/dev/null || module load python 2>/dev/null || true
module load nodejs 2>/dev/null || true   # only for the optional dedicated runner

if [ ! -d "$DIR/.venv" ]; then
  python3 -m venv "$DIR/.venv"
fi
source "$DIR/.venv/bin/activate"

# start.py reads .env, installs what is missing, starts the workers + ngrok.
exec python "$DIR/start.py"
