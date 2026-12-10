import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ChevronLeft, ChevronRight, ExternalLink, FileCode, Loader2, Pause, Play, Search, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/AppShell";
import { BatchDownloadMenu } from "@/components/BatchDownloadMenu";
import { FINISHED_STATUSES, RunnerPanel } from "@/components/RunnerPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getEvidenceRubric } from "@/lib/domain-authority";
import {
  getJob,
  getJobLogs,
  getJobRecordDetail,
  jobResultStats,
  listJobRecords,
  pumpJob,
  setJobStatus,
  startJob,
} from "@/lib/jobs.functions";
import { cleanCompanyName, formatEta } from "@/lib/req";

export const Route = createFileRoute("/_authenticated/jobs/$jobId")({
  head: () => ({
    meta: [
      { title: "Batch execution — RECYC Contact OSINT" },
      { name: "description", content: "Live progress, counters, ETA and streaming logs for a running enrichment batch." },
      { property: "og:title", content: "Batch execution — RECYC Contact OSINT" },
      { property: "og:description", content: "Monitor enrichment progress in real time." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: JobDetail,
});

type RecordStatus = "all" | "done" | "failed" | "queued" | "processing";
type LogLine = { id: number; created_at: string; level: string; message: string };

/** How many raw log lines the page keeps in memory (the download has all of them). */
const RAW_LOG_KEEP = 1000;

function rankContacts(list: any[]): any[] {
  return [...list].sort((a: any, b: any) => {
    const scoreDiff = Number(b.confidence ?? 0) - Number(a.confidence ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    if (b.email && !a.email) return 1;
    if (a.email && !b.email) return -1;
    if (b.phone && !a.phone) return 1;
    if (a.phone && !b.phone) return -1;
    return 0;
  });
}

function scoreBadgeClass(score: number) {
  return score >= 5
    ? "bg-emerald-600 text-white hover:bg-emerald-700"
    : score === 4
      ? "bg-blue-600 text-white hover:bg-blue-700"
      : score === 3
        ? "bg-indigo-600 text-white hover:bg-indigo-700"
        : score === 2
          ? "bg-amber-600 text-white hover:bg-amber-700"
          : score === 1
            ? "bg-zinc-600 text-white hover:bg-zinc-700"
            : "bg-zinc-800 text-zinc-300";
}

function JobDetail() {
  const { jobId } = Route.useParams();
  const queryClient = useQueryClient();
  const fetchJob = useServerFn(getJob);
  const fetchLogs = useServerFn(getJobLogs);
  const fetchRecords = useServerFn(listJobRecords);
  const pump = useServerFn(pumpJob);
  const setStatus = useServerFn(setJobStatus);
  const resume = useServerFn(startJob);
  const logRef = useRef<HTMLDivElement>(null);

  // Small status payload only — records and logs are loaded separately below.
  const { data } = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => fetchJob({ data: { job_id: jobId } }),
    refetchInterval: (q) => ((q.state.data as any)?.job?.status === "running" ? 3000 : 20000),
  });

  const job: any = data?.job;
  const activeRows: any[] = data?.activeRows ?? [];
  const running = job?.status === "running";
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Client-side pump keeps the queue moving while the dashboard is open.
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        await pump({ data: { job_id: jobId } });
      } catch {
        /* transient — the scheduled worker also pumps this job */
      } finally {
        inFlight = false;
      }
      queryClient.invalidateQueries({ queryKey: ["job", jobId] });
    };
    void tick();
    const id = setInterval(tick, 4000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [running, jobId, pump, queryClient]);

  // ---- Raw execution log: incremental tail (only new lines are fetched) ----
  const [logs, setLogs] = useState<LogLine[]>([]);
  const lastLogId = useRef<number | null>(null);
  useEffect(() => {
    lastLogId.current = null;
    setLogs([]);
  }, [jobId]);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetchLogs({ data: { job_id: jobId, after_id: lastLogId.current, limit: lastLogId.current ? 500 : 200 } });
        if (cancelled || !res.logs.length) return;
        lastLogId.current = res.logs[res.logs.length - 1]!.id;
        setLogs((prev) => [...prev, ...(res.logs as LogLine[])].slice(-RAW_LOG_KEEP));
      } catch {
        /* next tick retries */
      }
    };
    void load();
    if (!running) return () => {
      cancelled = true;
    };
    const id = setInterval(load, 3000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [jobId, running, fetchLogs]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [logs.length]);

  // ---- Every record of the batch, paginated ----
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [statusFilter, setStatusFilter] = useState<RecordStatus>("all");
  const [order, setOrder] = useState<"recent" | "row">("recent");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(search.trim()), 350);
    return () => clearTimeout(id);
  }, [search]);
  useEffect(() => setPage(0), [statusFilter, order, debouncedSearch, pageSize]);

  const recordsQuery = useQuery({
    queryKey: ["job-records", jobId, page, pageSize, statusFilter, order, debouncedSearch],
    queryFn: () =>
      fetchRecords({
        data: {
          job_id: jobId,
          offset: page * pageSize,
          limit: pageSize,
          status: statusFilter,
          order,
          search: debouncedSearch,
        },
      }),
    placeholderData: keepPreviousData,
    refetchInterval: running ? 5000 : false,
  });
  const records: any[] = recordsQuery.data?.records ?? [];
  const recordTotal = recordsQuery.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(recordTotal / pageSize));

  const act = useMutation({
    mutationFn: async (kind: "pause" | "resume" | "stop") => {
      if (kind === "pause") await setStatus({ data: { job_id: jobId, status: "paused" } });
      if (kind === "resume") await resume({ data: { job_id: jobId } });
      if (kind === "stop") await setStatus({ data: { job_id: jobId, status: "stopped" } });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["job", jobId] });
      queryClient.invalidateQueries({ queryKey: ["job-records", jobId] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const total = job?.total_rows ?? 0;
  const processed = job?.processed_rows ?? 0;
  const pct = total ? Math.round((processed / total) * 100) : 0;
  const started = job?.started_at ? new Date(job.started_at).getTime() : null;
  const elapsed = started ? Math.max(0, now - started) : 0;
  const eta =
    started && processed > 0 && processed < total
      ? (elapsed / processed) * (total - processed)
      : null;
  // Stalled = the rows being processed have stopped sending heartbeats.
  const lastBeat = activeRows.reduce((max: number, r: any) => {
    const t = new Date(r.heartbeat_at ?? r.claimed_at ?? 0).getTime();
    return Number.isFinite(t) && t > max ? t : max;
  }, 0);
  const silentFor = lastBeat ? now - lastBeat : 0;
  const stalled = running && activeRows.length > 0 && silentFor > 90_000;

  return (
    <AppShell
      title={job?.name ?? "Batch execution"}
      description={job ? `${job.model} · ${job.file_name || "uploaded file"}` : "Loading batch…"}
      actions={
        <div className="flex flex-wrap gap-2">
          <BatchDownloadMenu job={job} />
          {running ? (
            <Button variant="outline" size="sm" onClick={() => act.mutate("pause")}>
              <Pause className="mr-2 h-4 w-4" /> Pause
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() => act.mutate("resume")}
              disabled={job?.status === "completed" || job?.status === "stopped"}
            >
              <Play className="mr-2 h-4 w-4" /> Resume
            </Button>
          )}
          <Button variant="destructive" size="sm" onClick={() => act.mutate("stop")}>
            <Square className="mr-2 h-4 w-4" /> Stop
          </Button>
        </div>
      }
    >
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">Live progress</CardTitle>
          <Badge variant={running ? "default" : "secondary"}>{job?.status ?? "…"}</Badge>
        </CardHeader>
        <CardContent className="space-y-4">
          <Progress value={pct} />
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
            {[
              ["Progress", `${pct}%`],
              ["Processed", `${processed.toLocaleString()} / ${total.toLocaleString()}`],
              ["Verified emails", (job?.valid_emails ?? 0).toLocaleString()],
              ["Failed", (job?.invalid_count ?? 0).toLocaleString()],
              ["ETA", eta ? formatEta(eta / 1000) : running ? "Calibrating…" : "—"],
            ].map(([label, value]) => (
              <div key={label}>
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="text-lg font-semibold tabular-nums">{value}</p>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
            <span>Elapsed: {formatEta(elapsed / 1000)}</span>
            <span>Active companies: {activeRows.length}</span>
            {activeRows.length ? <span>Retries happen automatically after the per-company deadline.</span> : null}
          </div>
          {stalled ? (
            <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
              No worker heartbeat for {formatEta(silentFor / 1000)}. The current rows will be reclaimed and retried automatically; other queued rows can continue.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <ResultStats jobId={jobId} running={running} />

      {/* How many rows run at once: only while the batch still has work. */}
      {job && !FINISHED_STATUSES.has(String(job.status)) ? <RunnerPanel job={job} /> : null}

      <Card className="mt-6">
        <CardHeader className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">Per-record activity &amp; Extracted Evidence</CardTitle>
            <span className="text-xs text-muted-foreground">
              {recordTotal.toLocaleString()} record(s){statusFilter !== "all" || debouncedSearch ? " matching" : " in this batch"} · every
              record is kept
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <div className="relative min-w-48 flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-9 pl-9"
                placeholder="Search company or NEQ…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                maxLength={120}
              />
            </div>
            <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as RecordStatus)}>
              <SelectTrigger className="h-9 w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All records</SelectItem>
                <SelectItem value="done">Finished</SelectItem>
                <SelectItem value="processing">Processing now</SelectItem>
                <SelectItem value="queued">Queued / retrying</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
              </SelectContent>
            </Select>
            <Select value={order} onValueChange={(v) => setOrder(v as "recent" | "row")}>
              <SelectTrigger className="h-9 w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="recent">Latest activity first</SelectItem>
                <SelectItem value="row">File row order</SelectItem>
              </SelectContent>
            </Select>
            <Select value={String(pageSize)} onValueChange={(v) => setPageSize(Number(v))}>
              <SelectTrigger className="h-9 w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="25">25 per page</SelectItem>
                <SelectItem value="50">50 per page</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {recordsQuery.isLoading ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading records…
            </p>
          ) : records.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {statusFilter !== "all" || debouncedSearch ? "No records match these filters." : "No records processed yet."}
            </p>
          ) : (
            records.map((rec, i) => (
              <RecordCard
                key={rec.id}
                jobId={jobId}
                record={rec}
                running={running}
                defaultOpen={page === 0 && i === 0}
              />
            ))
          )}

          {recordTotal > pageSize ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
              <span>
                Showing {(page * pageSize + 1).toLocaleString()}–{Math.min(recordTotal, (page + 1) * pageSize).toLocaleString()} of{" "}
                {recordTotal.toLocaleString()}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(0)}>
                  First
                </Button>
                <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <span className="tabular-nums">
                  Page {page + 1} / {pageCount}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page + 1 >= pageCount}
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
                <Button variant="outline" size="sm" disabled={page + 1 >= pageCount} onClick={() => setPage(pageCount - 1)}>
                  Last
                </Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">Raw execution log</CardTitle>
          <span className="text-xs text-muted-foreground">
            Latest {Math.min(logs.length, RAW_LOG_KEEP).toLocaleString()} lines · use Download for the complete log
          </span>
        </CardHeader>
        <CardContent>
          <div
            ref={logRef}
            className="h-80 overflow-y-auto rounded-md bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-emerald-300"
          >
            {logs.length === 0 ? (
              <p className="text-zinc-500">Waiting for output…</p>
            ) : (
              logs.map((log) => (
                <div key={log.id} className="whitespace-pre-wrap break-words">
                  <span className="text-zinc-500">
                    [{new Date(log.created_at).toLocaleTimeString()}]
                  </span>{" "}
                  <span
                    className={
                      log.level === "error"
                        ? "text-red-400"
                        : log.level === "warn"
                          ? "text-amber-300"
                          : "text-emerald-300"
                    }
                  >
                    {log.message}
                  </span>
                </div>
              ))
            )}
          </div>
        </CardContent>
      </Card>
    </AppShell>
  );
}

/**
 * One record of the batch. The summary comes with the page; the full evidence
 * and step-by-step log are fetched only when the record is opened.
 */
function RecordCard({
  jobId,
  record,
  running,
  defaultOpen,
}: {
  jobId: string;
  record: any;
  running: boolean;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const fetchDetail = useServerFn(getJobRecordDetail);
  const live = running && (record.status === "processing" || record.status === "queued");

  const detailQuery = useQuery({
    queryKey: ["job-record", jobId, record.row_index, record.company_name],
    queryFn: () =>
      fetchDetail({ data: { job_id: jobId, row_index: record.row_index, company_name: record.company_name } }),
    enabled: open,
    refetchInterval: open && live ? 4000 : false,
  });

  const steps = ((detailQuery.data?.logs ?? []) as LogLine[]).map((l) => {
    const split = String(l.message).split(" · ");
    return { ...l, text: split.slice(1).join(" · ") || String(l.message) };
  });

  // Full contacts once opened, light summary before that.
  const ranked = rankContacts((detailQuery.data?.contacts as any[]) ?? record.contacts ?? []);
  const contact = ranked[0] ?? null;
  const additionalContacts = ranked.slice(1);

  const savedStep = [...steps].reverse().find((s) => s.text.startsWith("Saved"));
  const scoreFromLog = savedStep ? /score (\d)\/5/.exec(savedStep.text)?.[1] : undefined;
  const score = contact ? Number(contact.confidence ?? 0) : scoreFromLog ? Number(scoreFromLog) : 0;
  const rubric = getEvidenceRubric(score, Boolean(contact?.phone || contact?.address));
  const verified = contact && ["Verified", "MX Verified"].includes(String(contact.verification_status));

  const outcome =
    record.status === "processing"
      ? "searching…"
      : record.status === "queued"
        ? record.attempts > 0
          ? "retry queued"
          : "queued"
        : record.status === "failed"
          ? "failed"
          : contact
            ? `${contact.email ?? "no email"} · ${contact.verification_status ?? "Unverified"} · score ${score}/5`
            : "saved · no contact";

  // Gather extracted proof sources from contact details and step logs.
  const rawSources: Array<{ url: string; selector: string; points: string[]; htmlPreview: string }> = [];
  const seenUrls = new Set<string>();
  for (const src of (contact?.verification_details?.extracted_sources ?? []) as any[]) {
    if (src?.url && !seenUrls.has(src.url)) {
      seenUrls.add(src.url);
      rawSources.push({
        url: src.url,
        selector: src.selector || "Web Source",
        points: src.extraction_points || [],
        htmlPreview: src.html_preview || "",
      });
    }
  }
  for (const s of steps) {
    const text = String(s.text || "");
    if (text.includes("[RAW SOURCE]") || text.includes("[RAW EXECUTION]")) {
      const url = text.match(/(https?:\/\/[^\s|]+)/)?.[1] ?? "";
      const type = text.match(/Type:\s*([^|]+)/)?.[1]?.trim() ?? "Extraction Source";
      const ptsMatch = text.match(/Points:\s*([^|(]+)/);
      const points = ptsMatch?.[1]?.trim() ? ptsMatch[1]!.trim().split(", ") : [];
      const htmlMatch = text.match(/\(HTML:\s*([\s\S]*?)\)$/);
      if (url && !seenUrls.has(url)) {
        seenUrls.add(url);
        rawSources.push({ url, selector: type, points, htmlPreview: htmlMatch?.[1] ?? "" });
      }
    }
  }

  return (
    <details
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      className="group rounded-lg border border-border bg-card/60 p-4 transition-all"
    >
      <summary className="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium select-none">
        <div className="flex min-w-0 items-center gap-2">
          <ChevronRight className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90 text-muted-foreground" />
          <span className="font-semibold truncate">
            [{record.row_index + 1}] {cleanCompanyName(record.company_name)}
          </span>
          <span className="text-xs text-muted-foreground hidden sm:inline">{contact?.email ? `· ${contact.email}` : ""}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Badge className={`text-[11px] font-mono px-2 py-0.5 ${scoreBadgeClass(score)}`}>
            Score {score}/5 · {rubric.label}
          </Badge>
          <Badge
            variant={record.status === "failed" ? "destructive" : verified && record.status === "done" ? "default" : "secondary"}
            className="max-w-[22rem] truncate"
          >
            {outcome}
          </Badge>
        </div>
      </summary>

      {open ? (
        <div className="mt-4 space-y-4 border-t border-border pt-4">
          {record.error && record.status !== "done" ? (
            <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
              Last attempt ({record.attempts}): {record.error}
            </p>
          ) : null}

          {/* Discovered Contact Card & Rubric Criteria */}
          <div className="rounded-md border border-border/80 bg-muted/40 p-3 text-xs space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <span className="text-muted-foreground block text-[10px] uppercase tracking-wider font-semibold">Executive</span>
                <span className="font-medium text-foreground">
                  {contact?.executive_name || "—"} {contact?.title ? `(${contact.title})` : ""}
                </span>
              </div>
              <div>
                <span className="text-muted-foreground block text-[10px] uppercase tracking-wider font-semibold">Email</span>
                <span className="font-mono font-medium text-emerald-600 dark:text-emerald-400">
                  {contact?.email || "No email discovered"}
                </span>
              </div>
              <div>
                <span className="text-muted-foreground block text-[10px] uppercase tracking-wider font-semibold">Phone</span>
                <span className="font-mono text-foreground">{contact?.phone || "—"}</span>
              </div>
              <div>
                <span className="text-muted-foreground block text-[10px] uppercase tracking-wider font-semibold">Domain</span>
                {contact?.domain ? (
                  <a
                    href={`https://${contact.domain}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-mono text-primary hover:underline"
                  >
                    {contact.domain} <ExternalLink className="h-3 w-3" />
                  </a>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </div>
            </div>

            <div className="mt-2 border-t border-border/60 pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-[11px]">
              <div>
                <span className="font-semibold text-muted-foreground">Evidence Criteria: </span>
                <span className="text-foreground">{rubric.criteria}</span>
              </div>
              <div className="shrink-0">
                <span className="font-semibold text-muted-foreground">Action: </span>
                <span className="font-medium text-primary">{rubric.action}</span>
              </div>
            </div>
          </div>

          {/* Discovered Additional Leadership Executives */}
          {additionalContacts.length > 0 && (
            <div className="rounded-md border border-border/80 bg-muted/20 p-3 text-xs space-y-2">
              <div className="flex items-center gap-1.5 font-semibold text-foreground text-[11px]">
                <span>Additional Leadership Executives ({additionalContacts.length})</span>
              </div>
              <div className="divide-y divide-border/40">
                {additionalContacts.map((ac: any, aIdx: number) => (
                  <div key={ac.id || aIdx} className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2 py-1.5 first:pt-0 last:pb-0">
                    <div>
                      <span className="font-medium text-foreground">{ac.executive_name || "—"}</span>
                      {ac.title && <span className="text-[10px] text-muted-foreground block truncate">{ac.title}</span>}
                    </div>
                    <div className="font-mono text-emerald-600 dark:text-emerald-400">
                      {ac.email || <span className="text-muted-foreground font-sans">No email</span>}
                    </div>
                    <div className="font-mono text-muted-foreground">{ac.phone || "—"}</div>
                    <div className="flex items-center gap-1">
                      <Badge variant="outline" className="text-[10px] font-mono">
                        {ac.verification_status || "Unverified"}
                      </Badge>
                      <span className="text-[10px] text-muted-foreground">Score {ac.confidence ?? 0}/5</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {detailQuery.isLoading ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading evidence and audit log…
            </p>
          ) : detailQuery.isError ? (
            <p className="text-xs text-destructive">
              Could not load this record's details: {(detailQuery.error as Error)?.message}.{" "}
              <button type="button" className="underline" onClick={() => void detailQuery.refetch()}>
                Retry
              </button>
            </p>
          ) : (
            <>
              {/* Extracted Evidence & Proof (HTML / Live Pages) */}
              {rawSources.length > 0 && (
                <div className="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-950/10 p-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                    <FileCode className="h-4 w-4" />
                    <span>Extracted Proof &amp; Live Sources ({rawSources.length})</span>
                  </div>
                  <div className="space-y-2.5">
                    {rawSources.map((src, idx) => (
                      <div key={idx} className="rounded border border-border/80 bg-background/80 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <a
                            href={src.url.startsWith("http") ? src.url : undefined}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-mono font-medium text-primary hover:underline truncate max-w-md"
                          >
                            {src.url} <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <Badge variant="outline" className="text-[10px] uppercase font-mono">
                              {src.selector}
                            </Badge>
                            {src.points.map((pt, pIdx) => (
                              <Badge key={pIdx} variant="secondary" className="text-[10px] font-mono">
                                {pt}
                              </Badge>
                            ))}
                          </div>
                        </div>
                        {src.htmlPreview && (
                          <details className="mt-2 text-xs">
                            <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground">
                              Show extracted HTML / Text preview
                            </summary>
                            <pre className="mt-1.5 max-h-36 overflow-y-auto rounded bg-zinc-950 p-2 text-[11px] font-mono leading-relaxed text-zinc-300 border border-zinc-800 whitespace-pre-wrap break-all">
                              {src.htmlPreview}
                            </pre>
                          </details>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Step-by-step Audit Logs */}
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground font-medium">
                  View step-by-step audit logs ({steps.length} entries)
                </summary>
                {steps.length === 0 ? (
                  <p className="mt-2 text-muted-foreground">No activity logged for this record yet.</p>
                ) : (
                  <ol className="mt-2 space-y-1 border-l border-border pl-4 font-mono text-[11px]">
                    {steps.map((s) => (
                      <li
                        key={s.id}
                        className={
                          s.level === "error"
                            ? "text-destructive"
                            : s.level === "warn"
                              ? "text-amber-600 dark:text-amber-400"
                              : s.level === "success"
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-muted-foreground"
                        }
                      >
                        <span className="opacity-60">{new Date(s.created_at).toLocaleTimeString()}</span> {s.text}
                      </li>
                    ))}
                  </ol>
                )}
              </details>
            </>
          )}
        </div>
      ) : null}
    </details>
  );
}


/** Upload numbers (duplicates merged...) and what the batch has found so far. */
function ResultStats({ jobId, running }: { jobId: string; running: boolean }) {
  const fetchStats = useServerFn(jobResultStats);
  const { data, isFetching, refetch } = useQuery({
    queryKey: ["job-result-stats", jobId],
    queryFn: () => fetchStats({ data: { job_id: jobId } }),
    refetchInterval: running ? 30_000 : false,
  });
  if (!data) return null;
  const pct = (n: number, of: number) => (of ? ` (${Math.round((n / of) * 100)}%)` : "");
  const done = data.rows.done;
  const up = data.upload;
  const groups: { title: string; items: [string, string][] }[] = [];
  if (up) {
    groups.push({
      title: "Uploaded file",
      items: [
        ["Lines in file", up.fileLines.toLocaleString()],
        ["Repeated lines (same company)", up.duplicateLines.toLocaleString()],
        ["Companies after removing repeats", up.companies.toLocaleString()],
        ["Lines without a company name", up.skippedNoName.toLocaleString()],
        ["Sent to this batch", up.selected.toLocaleString()],
        ["Already in file: contact names", up.inFile.contact.toLocaleString()],
        ["Already in file: emails", up.inFile.email.toLocaleString()],
        ["Already in file: phones", up.inFile.phone.toLocaleString()],
      ],
    });
  }
  groups.push({
    title: "Rows",
    items: [
      ["Total", data.rows.total.toLocaleString()],
      ["Processed", done.toLocaleString()],
      ["Failed", data.rows.failed.toLocaleString()],
      ["Waiting / in progress", (data.rows.queued + data.rows.processing).toLocaleString()],
    ],
  });
  const c = data.companies;
  groups.push({
    title: "Found (per company, of processed)",
    items: [
      ["Resolved (email, phone or website)", `${c.resolved.toLocaleString()}${pct(c.resolved, done)}`],
      ["Email found", `${c.anyEmail.toLocaleString()}${pct(c.anyEmail, done)}`],
      ["  of which a person's own email", `${c.personalEmail.toLocaleString()}${pct(c.personalEmail, done)}`],
      ["  of which company mailbox only", `${c.genericEmailOnly.toLocaleString()}${pct(c.genericEmailOnly, done)}`],
      ["Verified / MX-verified email", `${c.verifiedEmail.toLocaleString()}${pct(c.verifiedEmail, done)}`],
      ["Phone found", `${c.phone.toLocaleString()}${pct(c.phone, done)}`],
      ["Website found", `${c.domain.toLocaleString()}${pct(c.domain, done)}`],
      ["Named person", `${c.namedPerson.toLocaleString()}${pct(c.namedPerson, done)}`],
      ["Nothing found", `${c.notFound.toLocaleString()}${pct(c.notFound, done)}`],
      ["Contacts saved (all rows)", data.contactsSaved.toLocaleString()],
    ],
  });
  return (
    <Card className="mt-6">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base">Statistics</CardTitle>
        <Button variant="ghost" size="sm" onClick={() => void refetch()} disabled={isFetching}>
          {isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : "Refresh"}
        </Button>
      </CardHeader>
      <CardContent className="grid gap-6 md:grid-cols-3">
        {groups.map((g) => (
          <div key={g.title} className="space-y-1">
            <p className="text-sm font-medium">{g.title}</p>
            {g.items.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3 text-xs">
                <span className="whitespace-pre text-muted-foreground">{label}</span>
                <span className="font-medium tabular-nums">{value}</span>
              </div>
            ))}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
