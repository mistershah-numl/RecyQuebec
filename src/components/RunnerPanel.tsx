import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Cpu, Loader2, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getRunnerStatus, getSettings, setJobParallelRows, type RunnerInfo } from "@/lib/jobs.functions";
import { MAX_IN_APP_PARALLEL_ROWS, PARALLEL_CHOICES } from "@/lib/parallel";

/** Batches in these states have nothing left to process: no parallel-rows control. */
export const FINISHED_STATUSES = new Set(["completed", "stopped"]);

const SETTINGS_VALUE = "settings";

function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
}

function RunnerLine({ r, now }: { r: RunnerInfo; now: number }) {
  const down = r.backends.filter((b) => b.down).length;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border p-2 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <Server className="h-4 w-4 text-muted-foreground" />
        {r.label || r.hostname}
      </span>
      <Badge className={r.online ? "bg-emerald-600 text-white hover:bg-emerald-700" : ""} variant={r.online ? "default" : "secondary"}>
        {r.online ? (r.status === "draining" ? "stopping" : "online") : "offline"}
      </Badge>
      <span>
        Working on <b className="tabular-nums text-foreground">{r.active_rows}</b> / {r.max_concurrency}
      </span>
      <span>
        Done <b className="tabular-nums text-foreground">{r.rows_done.toLocaleString()}</b> · failed{" "}
        <b className="tabular-nums text-foreground">{r.rows_failed.toLocaleString()}</b>
      </span>
      {r.backends.length ? (
        <span>
          {r.backends.length} worker process(es){down ? ` · ${down} not responding` : ""}
        </span>
      ) : null}
      {r.slurm_job_id ? <span>SLURM job {r.slurm_job_id}</span> : null}
      {r.db_state ? (
        <span className={r.db_state === "ok" ? "" : "font-medium text-amber-600"}>
          Database {r.db_state === "ok" ? "ok" : r.db_state === "slow" ? "slow — runner eased off" : r.db_state === "down" ? "not answering — runner waiting" : "almost full — no new rows"}
          {r.db_cap !== null && r.db_state !== "ok" ? ` (max ${r.db_cap} rows)` : ""}
          {r.db_usage_mb !== null ? ` · ${r.db_usage_mb}${r.db_limit_mb ? ` / ${r.db_limit_mb}` : ""} MB used` : ""}
        </span>
      ) : null}
      <span>seen {ago(r.last_seen, now)}</span>
    </div>
  );
}

/**
 * "Processing" card: who processes the queue (dedicated runner or the web app)
 * and, for a batch that is not finished, how many rows run at the same time.
 */
export function RunnerPanel({ job }: { job?: any }) {
  const queryClient = useQueryClient();
  const fetchStatus = useServerFn(getRunnerStatus);
  const status = useQuery({
    queryKey: ["runner-status"],
    queryFn: () => fetchStatus(),
    refetchInterval: 15_000,
    staleTime: 10_000,
  });
  const fetchSettings = useServerFn(getSettings);
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: () => fetchSettings() });
  const saveParallel = useServerFn(setJobParallelRows);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  const runners = status.data?.runners ?? [];
  const online = runners.filter((r) => r.online);
  const ceiling = online.reduce((m, r) => Math.max(m, r.max_concurrency), 0);

  const perBatch = Number((job?.targets as { parallelRows?: number } | null)?.parallelRows);
  const hasPerBatch = Number.isInteger(perBatch) && perBatch >= 1;
  const fromSettings = Number(settings?.batch_size ?? settings?.default_batch_size ?? 2) || 2;
  const current = hasPerBatch ? perBatch : fromSettings;
  const effective = online.length ? Math.min(current, ceiling || current) : Math.min(current, MAX_IN_APP_PARALLEL_ROWS);
  const showControl = Boolean(job) && !FINISHED_STATUSES.has(String(job?.status));
  const workerUrl = String((settings as { osint_worker_url?: string | null } | undefined)?.osint_worker_url ?? "").trim();
  let workerHost = "";
  try {
    workerHost = workerUrl ? new URL(workerUrl).host : "";
  } catch {
    workerHost = workerUrl;
  }

  const save = useMutation({
    mutationFn: (n: number | null) => saveParallel({ data: { job_id: job.id, parallel_rows: n } }),
    onSuccess: (res) => {
      toast.success(
        res.parallel_rows === null
          ? `Back to the Settings value (${fromSettings}).`
          : `${res.parallel_rows} row(s) at the same time — applies within a few seconds.`,
      );
      queryClient.invalidateQueries({ queryKey: ["job", job.id] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const choices = [...new Set<number>([...PARALLEL_CHOICES, current])].sort((a, b) => a - b);

  return (
    <Card className="mt-6">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Cpu className="h-4 w-4" /> Processing
        </CardTitle>
        {online.length ? (
          <Badge className="bg-emerald-600 text-white hover:bg-emerald-700">Dedicated runner</Badge>
        ) : (
          <Badge variant="secondary">Web app</Badge>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {showControl ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">Rows processed at the same time</span>
            <Select
              value={hasPerBatch ? String(current) : SETTINGS_VALUE}
              onValueChange={(v) => save.mutate(v === SETTINGS_VALUE ? null : Number(v))}
              disabled={save.isPending}
            >
              <SelectTrigger className="h-9 w-44" aria-label="Rows processed at the same time">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SETTINGS_VALUE}>Settings value ({fromSettings})</SelectItem>
                {choices.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : null}
            <span className="text-xs text-muted-foreground">
              Effective now: {effective}
              {online.length
                ? ` (the runner allows up to ${ceiling})`
                : current > MAX_IN_APP_PARALLEL_ROWS
                  ? ` (the web app runs at most ${MAX_IN_APP_PARALLEL_ROWS})`
                  : ""}
            </span>
          </div>
        ) : null}

        {online.length ? (
          <p className="text-xs text-muted-foreground">
            A dedicated runner processes the queue straight from the database, so the batch keeps going when this page
            is closed. It slows down by itself if the database gets busy and keeps a local backup of every record.
          </p>
        ) : (
          <div className="space-y-1.5 text-xs text-muted-foreground">
            <p>
              <b className="text-foreground">Web app mode (normal).</b> While a batch page is open, the web app sends
              each row to your OSINT worker
              {workerHost ? (
                <>
                  {" "}
                  (<span className="font-mono text-foreground">{workerHost}</span>, from Settings — e.g. Colab + ngrok)
                </>
              ) : (
                " (no worker URL in Settings yet — only built-in searching is used)"
              )}{" "}
              and saves the results. Nothing is wrong: the worker is used.
            </p>
            <p>
              The <b className="text-foreground">dedicated runner</b> is optional, for thousands of rows: it takes rows
              straight from the database without an open tab, protects the database and backs up every record locally.
              Start it with <span className="font-mono text-foreground">python osint-worker/start.py</span> (see
              osint-worker/README.md).
            </p>
            {status.data && !status.data.available ? (
              <p className="font-medium text-amber-600">
                One-time setup missing: run supabase/migrations/20261202130000_dedicated_batch_runner.sql in the Supabase
                SQL editor, otherwise the web app cannot see a runner.
              </p>
            ) : null}
          </div>
        )}
        {runners.map((r) => (
          <RunnerLine key={r.id} r={r} now={now} />
        ))}
      </CardContent>
    </Card>
  );
}
