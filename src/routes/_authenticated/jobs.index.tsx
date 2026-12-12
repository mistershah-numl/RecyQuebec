import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { FileSpreadsheet, Loader2, PanelRightClose, PanelRightOpen, Trash2, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/AppShell";
import { BatchDownloadMenu } from "@/components/BatchDownloadMenu";
import { ManualRowsEntry } from "@/components/ManualRowsEntry";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  appendJobRows,
  createJob,
  deleteJob,
  findAlreadyChecked,
  getSettings,
  listJobs,
  purgeCheckedKeys,
  startJob,
} from "@/lib/jobs.functions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AI_FALLBACK_THRESHOLDS, EMPLOYEE_BANDS, OSINT_SOURCES, employeeBandsInFile, availableModels, type ReqRow, type SavedAiService } from "@/lib/req";
import { COLUMN_ROLES, detectColumns, knownContactFromSourceRow, type ColumnMap, type ColumnRole } from "@/lib/columns";
import { buildRows, readSpreadsheet, type LoadedSheet } from "@/lib/sheet-import";
import { listAiServices } from "@/lib/ai-services.functions";
import { MAX_IN_APP_PARALLEL_ROWS, PARALLEL_CHOICES } from "@/lib/parallel";
import { RunnerPanel } from "@/components/RunnerPanel";

export const Route = createFileRoute("/_authenticated/jobs/")({
  head: () => ({
    meta: [
      { title: "Batch Jobs — RECYC Contact OSINT" },
      { name: "description", content: "Upload REQ CSV or Excel files and run enrichment batches at scale." },
      { property: "og:title", content: "Batch Jobs — RECYC Contact OSINT" },
      { property: "og:description", content: "Upload, slice and execute large REQ enrichment batches." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: JobsPage,
});

const CHUNK = 500;

function JobsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);

  const fetchJobs = useServerFn(listJobs);
  const create = useServerFn(createJob);
  const append = useServerFn(appendJobRows);
  const start = useServerFn(startJob);
  const remove = useServerFn(deleteJob);
  const checkDuplicates = useServerFn(findAlreadyChecked);
  const purgeDuplicates = useServerFn(purgeCheckedKeys);

  const [rows, setRows] = useState<ReqRow[]>([]);
  const [fileName, setFileName] = useState("");
  const [fileHeaders, setFileHeaders] = useState<string[]>([]);
  // the parsed file, kept so the rows can be rebuilt when a column is reassigned
  const sheetRef = useRef<LoadedSheet | null>(null);
  const [columnMap, setColumnMap] = useState<ColumnMap | null>(null);
  const [mergeRepeated, setMergeRepeated] = useState(true);
  const [loadInfo, setLoadInfo] = useState<{ headerRow: number; sheetName: string | null; merged: number; skipped: number } | null>(null);
  const [startRow, setStartRow] = useState(0);
  const [endRow, setEndRow] = useState(0);
  const [model, setModel] = useState<string>("google/gemini-3.6-flash");
  const [targets, setTargets] = useState({
    email: true,
    phone: true,
    domain: true,
    registry: true,
    directories: true,
    address: true,
    linkedin: true,
    facebook: true,
    domainGuess: true,
    deepCrawl: true,
    companyStatus: true,
    serper: true,
    useAiFallback: true,
    skipOsint: false,
    aiFallbackMinScore: 0,
    // When the AI key is refused / out of credits: keep the OSINT result or not.
    aiUnavailable: "auto" as "auto" | "save" | "skip",

    allowGenericEmail: true,
    countryLock: true,
    // Off by default: "Direction - <Company>" placeholders only when the user asks.
    institutionalFallback: false,
    // 10 = everyone found (the old behaviour), 1 = main contact only
    contactsPerCompany: 10,
    // optional checks, off unless the user ticks them
    creditSaver: false,
    chainGuard: false,
    preferMainMailbox: false,
    skipNumbered: false,
  });

  /** "settings" = use the Settings page value; otherwise a number of rows at the same time. */
  const [parallelRows, setParallelRows] = useState("settings");
  const [keywords, setKeywords] = useState("");
  const [region, setRegion] = useState("Canada");
  const [customSites, setCustomSites] = useState("");

  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [dupes, setDupes] = useState<null | { items: { key: string; label: string }[]; count: number }>(
    null,
  );
  const [skipSet, setSkipSet] = useState<Set<string>>(new Set());
  const matchedKeysRef = useRef<string[]>([]);


  const [skipBands, setSkipBands] = useState<Set<string>>(new Set());
  const [showRecent, setShowRecent] = useState(true);
  useEffect(() => {
    try {
      if (window.localStorage.getItem("recyc.showRecentBatches") === "0") setShowRecent(false);
    } catch {
      /* private mode */
    }
  }, []);
  const toggleRecent = (v: boolean) => {
    setShowRecent(v);
    try {
      window.localStorage.setItem("recyc.showRecentBatches", v ? "1" : "0");
    } catch {
      /* private mode */
    }
  };
  const [skipUnknownBand, setSkipUnknownBand] = useState(false);

  const [checkingDupes, setCheckingDupes] = useState(false);
  const [dragging, setDragging] = useState(false);

  const fetchSettings = useServerFn(getSettings);
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: () => fetchSettings() });
  const fetchAiServices = useServerFn(listAiServices);
  const { data: aiServices } = useQuery({ queryKey: ["ai-services"], queryFn: () => fetchAiServices() });
  const models = availableModels(
    (settings ?? {}) as Record<string, unknown>,
    (aiServices ?? []) as SavedAiService[],
  );

  const { data: jobs } = useQuery({
    queryKey: ["jobs"],
    queryFn: () => fetchJobs(),
    refetchInterval: 5000,
  });

  function applyColumns(map: ColumnMap, merge: boolean, quiet = false) {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const { rows: built, merged, skipped } = buildRows(sheet, map, merge);
    setColumnMap(map);
    setRows(built);
    setStartRow(0);
    setEndRow(Math.min(built.length, 500));
    setLoadInfo({ headerRow: sheet.headerRow, sheetName: sheet.sheetName, merged, skipped });
    if (!quiet) toast.success(`${built.length.toLocaleString()} companies ready`);
  }

  async function handleFile(file: File) {
    setFileName(file.name);
    let sheet: LoadedSheet;
    try {
      sheet = await readSpreadsheet(file);
    } catch (err) {
      toast.error(`Could not read ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (!sheet.records.length) {
      toast.error("No rows found in this file.");
      return;
    }
    sheetRef.current = sheet;
    const map = detectColumns(sheet.headers);
    const { rows: built, merged, skipped } = buildRows(sheet, map, mergeRepeated);
    if (built.length === 0) {
      toast.error("No usable rows found. Pick the company-name column below, or check the file.");
    }
    setColumnMap(map);
    setRows(built);
    setFileHeaders(sheet.headers);
    setStartRow(0);
    setEndRow(Math.min(built.length, 500));
    setLoadInfo({ headerRow: sheet.headerRow, sheetName: sheet.sheetName, merged, skipped });
    toast.success(
      `${built.length.toLocaleString()} companies loaded from ${file.name}` +
        (merged ? ` · ${merged.toLocaleString()} repeated line(s) of the same company merged` : "") +
        ` · ${sheet.headers.length} original column(s) preserved for export`,
    );
  }

  /** What the file already gives, so the user sees what is left to find. */
  const fileStats = useMemo(() => {
    if (!columnMap || !rows.length) return null;
    let contact = 0;
    let email = 0;
    let phone = 0;
    let website = 0;
    for (const r of rows) {
      const k = knownContactFromSourceRow(r.source_row, columnMap);
      if (k.name) contact += 1;
      if (k.email) email += 1;
      if (k.phone) phone += 1;
      if (k.website) website += 1;
    }
    return { contact, email, phone, website };
  }, [rows, columnMap]);

  const bandCounts = useMemo(() => {
    const map: Record<string, number> = {};
    let unknown = 0;
    for (const r of rows) {
      if (r.employee_band) map[r.employee_band] = (map[r.employee_band] ?? 0) + 1;
      else unknown += 1;
    }
    return { map, unknown };
  }, [rows]);
  /** Size codes (O, A … H) found in the file: the employee-count filter is shown only then. */
  const hasBandData = Object.keys(bandCounts.map).length > 0;
  /** Only the codes this file really holds (A to J in one file, O to H in another). */
  const bandsInFile = useMemo(() => employeeBandsInFile(bandCounts.map), [bandCounts]);
  const skipPreset = (codes: string[]) => {
    setSkipBands(new Set(codes.filter((c) => bandCounts.map[c])));
    setStartRow(0);
  };
  /** Rows left after the employee-count filter — everything downstream uses these. */
  const eligibleRows = useMemo(
    () =>
      hasBandData
        ? rows.filter((r) => {
            const band = r.employee_band;
            if (!band) return !skipUnknownBand;
            return !skipBands.has(band);
          })
        : rows,
    [rows, skipBands, skipUnknownBand, hasBandData],
  );
  const excludedCount = rows.length - eligibleRows.length;

  const rowKey = (r: { neq?: string | null; company_name: string }) =>
    (r.neq && String(r.neq).trim()) || r.company_name.trim().toLowerCase();

  /** Warn before re-processing companies that were already enriched. */
  async function preflight() {
    const slice = eligibleRows.slice(startRow, endRow);
    if (!slice.length) {
      toast.error("Selected range is empty.");
      return;
    }
    setCheckingDupes(true);
    try {
      const res: any = await checkDuplicates({
        data: { keys: slice.map((r) => ({ neq: r.neq ?? null, company_name: r.company_name })) },
      });
      const matched: string[] = res?.matched ?? [];
      const set = new Set(matched);
      const hit = slice.filter((r) => set.has(rowKey(r as any)));
      matchedKeysRef.current = matched;
      if (hit.length) {
        const seen = new Set<string>();
        const items: { key: string; label: string }[] = [];
        for (const r of hit) {
          const k = rowKey(r as any);
          if (seen.has(k)) continue;
          seen.add(k);
          items.push({ key: k, label: r.company_name + (r.neq ? ` · NEQ ${r.neq}` : "") });
        }
        setSkipSet(new Set(items.map((i) => i.key)));
        setDupes({ items, count: hit.length });
        return;
      }

      launch.mutate({ skip: [] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not check for previous results.");
    } finally {
      setCheckingDupes(false);
    }
  }

  const launch = useMutation({
    mutationFn: async ({ skip }: { skip: string[] }) => {
      const matched = new Set(matchedKeysRef.current);
      const skipKeys = new Set(skip);
      let base = eligibleRows.slice(startRow, endRow);
      if (skipKeys.size) {
        base = base.filter((r) => !skipKeys.has(rowKey(r as any)));
        if (base.length === 0)
          throw new Error("All rows in this range were already checked — nothing left to process.");
      }
      if (matched.size) {
        const dup = base.filter((r) => matched.has(rowKey(r as any)));
        if (dup.length) {
          await purgeDuplicates({
            data: { keys: dup.map((r) => ({ neq: r.neq ?? null, company_name: r.company_name })) },
          });
        }
      }

      const slice = base.map((r, i) => ({
        row_index: startRow + i,
        neq: r.neq,
        company_name: r.company_name,
        postal_code: r.postal_code,
        city: r.city,
        source_row: r.source_row,
      }));
      if (slice.length === 0) throw new Error("Selected range is empty.");

      const { id } = await create({
        data: {
          name: `${fileName || "REQ batch"} · rows ${startRow}–${endRow}`,
          file_name: fileName,
          model,
          source_headers: fileHeaders,
          targets: {
            ...targets,
            // which column holds the contact / phone / email... read again by the enricher
            ...(columnMap ? { columnMap } : {}),
            // shown on the batch page next to what was found
            uploadStats: {
              fileLines: sheetRef.current?.records.length ?? rows.length,
              duplicateLines: loadInfo?.merged ?? 0,
              companies: rows.length,
              skippedNoName: loadInfo?.skipped ?? 0,
              inFile: fileStats ?? { contact: 0, email: 0, phone: 0, website: 0 },
              selected: slice.length,
            },
            ...(parallelRows !== "settings" ? { parallelRows: Number(parallelRows) } : {}),
            skippedEmployeeBands: hasBandData ? [...skipBands] : [],
            skipUnknownEmployeeBand: hasBandData ? skipUnknownBand : false,
            keywords,
            region,
            customSites: customSites
              .split(/[\s,;]+/)
              .map((x) => x.trim())
              .filter(Boolean)
              .slice(0, 12),
          },
          start_row: startRow,
          end_row: endRow,
        },
      });

      for (let i = 0; i < slice.length; i += CHUNK) {
        await append({ data: { job_id: id, rows: slice.slice(i, i + CHUNK) } });
        setUploadPct(Math.round(Math.min(100, ((i + CHUNK) / slice.length) * 100)));
      }
      await start({ data: { job_id: id } });
      return id;
    },
    onSuccess: (id) => {
      setUploadPct(null);
      setDupes(null);
      queryClient.invalidateQueries({ queryKey: ["jobs"] });
      navigate({ to: "/jobs/$jobId", params: { jobId: id } });
    },
    onError: (e: Error) => {
      setUploadPct(null);
      toast.error(e.message);
    },
  });

  const selected = Math.max(0, Math.min(endRow, eligibleRows.length) - startRow);

  return (
    <AppShell title="Batch Jobs" description="Upload a Quebec REQ file and execute a range of rows">
      {!showRecent ? (
        <div className="mb-4 flex justify-end">
          <Button type="button" size="sm" variant="outline" onClick={() => toggleRecent(true)} aria-expanded={false}>
            <PanelRightOpen className="mr-1 h-4 w-4" />
            Show recent batches{(jobs ?? []).length ? ` (${(jobs ?? []).length})` : ""}
          </Button>
        </div>
      ) : null}
      <div
        className={
          showRecent
            ? "grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.6fr)_minmax(320px,1fr)]"
            : "grid gap-6"
        }
      >
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">1 · Upload REQ file</CardTitle>
            <CardDescription>
              Any CSV or Excel list of companies (REQ, iCRIQ, your own sheet). A company-name column is enough; NEQ,
              city, postal code and contact columns help when present.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <Tabs defaultValue="file">
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="file">Upload a file</TabsTrigger>
                <TabsTrigger value="manual">Enter manually</TabsTrigger>
              </TabsList>
              <TabsContent value="file" className="mt-4">
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleFile(file);
              }}
              onClick={() => inputRef.current?.click()}
              className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed p-8 text-center transition-colors ${
                dragging ? "border-primary bg-accent/50" : "border-border hover:bg-accent/30"
              }`}
            >
              <FileSpreadsheet className="mb-3 h-8 w-8 text-muted-foreground" />
              <p className="text-sm font-medium">Drag & drop your REQ file here</p>
              <p className="text-xs text-muted-foreground">or click to browse · .csv .xlsx .xls</p>
              {rows.length > 0 ? (
                <Badge className="mt-3" variant="secondary">
                  {fileName} · {rows.length.toLocaleString()} rows
                </Badge>
              ) : null}
              <input
                ref={inputRef}
                type="file"
                accept=".csv,.xlsx,.xls"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleFile(file);
                }}
              />
            </div>
              </TabsContent>
              <TabsContent value="manual" className="mt-4">
                <ManualRowsEntry
                  onApply={(manualRows, headers) => {
                    sheetRef.current = null;
                    setColumnMap(null);
                    setLoadInfo(null);
                    setRows(manualRows);
                    setFileHeaders(headers);
                    setFileName("Manual entry");
                    setStartRow(0);
                    setEndRow(manualRows.length);
                  }}
                />
              </TabsContent>
            </Tabs>

            {sheetRef.current && columnMap ? (
              <div className="space-y-3 rounded-lg border border-border p-3">
                <div>
                  <Label className="text-sm">Columns found in your file</Label>
                  <p className="text-xs text-muted-foreground">
                    Detected automatically
                    {loadInfo && loadInfo.headerRow > 0 ? ` (header on line ${loadInfo.headerRow + 1}, text above it ignored)` : ""}
                    {loadInfo?.sheetName ? ` · sheet "${loadInfo.sheetName}"` : ""}. Change any that are wrong. Only the
                    company name is required; a contact name, phone, email or website already in the file is used as a
                    starting point and the search fills in what is missing.
                  </p>
                </div>
                <div className={`grid gap-2 sm:grid-cols-2 ${showRecent ? "" : "xl:grid-cols-3"}`}>
                  {COLUMN_ROLES.map((role) => (
                    <div key={role.key} className="flex items-center justify-between gap-2 text-xs">
                      <span className={`min-w-0 truncate ${role.key === "company" ? "font-medium" : "text-muted-foreground"}`}>
                        {role.label}
                      </span>
                      <Select
                        value={columnMap[role.key as ColumnRole] ?? "__none"}
                        onValueChange={(v) => {
                          const next: ColumnMap = { ...columnMap };
                          if (v === "__none") delete next[role.key as ColumnRole];
                          else next[role.key as ColumnRole] = v;
                          applyColumns(next, mergeRepeated, true);
                        }}
                      >
                        <SelectTrigger className="h-7 w-40 max-w-[60%] shrink-0 text-xs sm:w-44">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none">Not in file</SelectItem>
                          {fileHeaders.map((h) => (
                            <SelectItem key={h} value={h}>
                              {h}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>
                <label className="flex items-start gap-2 text-xs">
                  <Checkbox
                    className="mt-0.5"
                    checked={mergeRepeated}
                    onCheckedChange={(v) => {
                      setMergeRepeated(Boolean(v));
                      applyColumns(columnMap, Boolean(v), true);
                    }}
                  />
                  <span>
                    One row per company
                    <span className="block text-muted-foreground">
                      Merges lines that repeat the same company (same NEQ, or same name and postal code), e.g. one line
                      per product in iCRIQ files.
                    </span>
                  </span>
                </label>
                <p className="text-xs">
                  {(sheetRef.current?.records.length ?? 0).toLocaleString()} lines in file ·{" "}
                  {(loadInfo?.merged ?? 0).toLocaleString()} repeated lines of the same company
                  {mergeRepeated ? " (merged)" : " (kept)"} · {rows.length.toLocaleString()} companies to search
                  {loadInfo?.skipped ? ` · ${loadInfo.skipped.toLocaleString()} lines without a company name skipped` : ""}
                  {fileStats
                    ? ` · already in the file: ${fileStats.contact.toLocaleString()} contact names, ${fileStats.email.toLocaleString()} emails, ${fileStats.phone.toLocaleString()} phones, ${fileStats.website.toLocaleString()} websites`
                    : ""}
                </p>
              </div>
            ) : null}


            {hasBandData ? (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label className="text-sm">Employee-count filter (sampling)</Label>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => skipPreset(EMPLOYEE_BANDS.filter((b) => b.tiny).map((b) => b.code))}
                  >
                    Skip 1-man shops (O, A, B)
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => skipPreset(["A", "B", "C"])}>
                    Skip A, B, C
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setSkipBands(new Set());
                      setSkipUnknownBand(false);
                    }}
                  >
                    Clear
                  </Button>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Codes found in this file: {bandsInFile.map((b) => b.code).join(", ")}. Tick a code to leave
                those companies out of this batch. They stay in your file, so you can run them later as their
                own batch.
              </p>
              <div className={`grid gap-2 sm:grid-cols-2 ${showRecent ? "" : "lg:grid-cols-3 xl:grid-cols-4"}`}>
                {bandsInFile.map((b) => (
                  <label key={b.code} className="flex items-center gap-2 text-xs">
                    <Checkbox
                      checked={skipBands.has(b.code)}
                      onCheckedChange={(v) => {
                        setSkipBands((prev) => {
                          const next = new Set(prev);
                          if (v) next.add(b.code);
                          else next.delete(b.code);
                          return next;
                        });
                        setStartRow(0);
                      }}
                    />
                    <span>
                      Skip {b.label}
                      {bandCounts.map[b.code] ? (
                        <span className="text-muted-foreground"> · {bandCounts.map[b.code]} rows</span>
                      ) : null}
                    </span>
                  </label>
                ))}
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={skipUnknownBand}
                    onCheckedChange={(v) => {
                      setSkipUnknownBand(Boolean(v));
                      setStartRow(0);
                    }}
                  />
                  <span>
                    Skip rows with no employee-count value
                    {bandCounts.unknown ? (
                      <span className="text-muted-foreground"> · {bandCounts.unknown} rows</span>
                    ) : null}
                  </span>
                </label>
              </div>
              {rows.length ? (
                <p className="text-xs">
                  {hasBandData
                    ? `${eligibleRows.length.toLocaleString()} of ${rows.length.toLocaleString()} rows kept · ${excludedCount.toLocaleString()} skipped`
                    : "No employee-count column detected in this file — add a column such as \"Employee count\", \"Nb employés\" or \"CD_NB_EMPL\" to use this filter."}
                </p>
              ) : null}
            </div>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="start">Start row</Label>
                <Input
                  id="start"
                  type="number"
                  min={0}
                  value={startRow}
                  onChange={(e) => setStartRow(Math.max(0, Number(e.target.value)))}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="end">End row</Label>
                <Input
                  id="end"
                  type="number"
                  min={0}
                  value={endRow}
                  onChange={(e) => setEndRow(Math.max(0, Number(e.target.value)))}
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              {[500, 1000, 5000].map((n) => (
                <Button
                  key={n}
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setEndRow(Math.min(eligibleRows.length || n, startRow + n))}
                >
                  +{n.toLocaleString()}
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setEndRow(eligibleRows.length)}
                disabled={!eligibleRows.length}
              >
                All ({eligibleRows.length.toLocaleString()})
              </Button>
            </div>

            <div className="space-y-2">
              <Label htmlFor="parallel-rows">Rows processed at the same time</Label>
              <Select value={parallelRows} onValueChange={setParallelRows}>
                <SelectTrigger id="parallel-rows" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="settings">
                    Settings value ({settings?.batch_size ?? settings?.default_batch_size ?? 2})
                  </SelectItem>
                  {PARALLEL_CHOICES.map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Can be changed later on the batch page while it runs. The web app runs at most{" "}
                {MAX_IN_APP_PARALLEL_ROWS} at once; higher values need the dedicated runner (supercomputer / server).
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="contacts-per-company">Contacts per company</Label>
              <Select
                value={String(targets.contactsPerCompany)}
                onValueChange={(v) => setTargets((t) => ({ ...t, contactsPerCompany: Number(v) }))}
              >
                <SelectTrigger id="contacts-per-company" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">Single (main contact only)</SelectItem>
                  <SelectItem value="3">Up to 3</SelectItem>
                  <SelectItem value="5">Up to 5</SelectItem>
                  <SelectItem value="10">Multiple (everyone found, up to 10)</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Single keeps one row per company: the best contact. Multiple also saves the other people found at the
                company (owners, managers), one row each, when they have their own name or email.
              </p>
            </div>

            <div className="space-y-2">
              <Label>AI model</Label>
              <Select value={model} onValueChange={setModel}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {models.map((m) => (
                    <SelectItem key={m.value} value={m.value}>
                      {m.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Built-in models are always available. Models needing your own key appear
                here once you save that key in API Settings.
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="keywords">Extra search keywords (optional)</Label>
              <Input
                id="keywords"
                placeholder="e.g. recyclage, propriétaire, courriel direction"
                value={keywords}
                onChange={(e) => setKeywords(e.target.value)}
                maxLength={120}
              />
              <p className="text-xs text-muted-foreground">
                Appended to every OSINT search query for this batch.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="region">Country / region scope</Label>
                <Input
                  id="region"
                  placeholder="Canada"
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                  maxLength={60}
                />
                <p className="text-xs text-muted-foreground">
                  Added to every query so results stay in this market.
                </p>
              </div>
              <div className="space-y-2">
                <Label className="block">Region filtering</Label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={targets.countryLock}
                    onCheckedChange={(v) => setTargets((t) => ({ ...t, countryLock: Boolean(v) }))}
                  />
                  <span>
                    Ignore foreign companies
                    <span className="block text-xs text-muted-foreground">
                      Drops websites of foreign look-alike companies (.fr, .us, .co.uk…). Once the company itself is
                      confirmed, its email is kept even on another country&rsquo;s domain (acme.de for acme.ca).
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={targets.allowGenericEmail}
                    onCheckedChange={(v) =>
                      setTargets((t) => ({ ...t, allowGenericEmail: Boolean(v) }))
                    }
                  />
                  <span>
                    Use the company's generic email when no executive email is found
                    <span className="block text-xs text-muted-foreground">
                      On: keeps the firm's own published mailbox (info@, contact@, ventes@...) when no person's address
                      is found. Off: only a person's own address is kept. Either way, emails are only taken from pages
                      where they are published, never guessed (no firstname.lastname@ addresses).
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={targets.institutionalFallback}
                    onCheckedChange={(v) =>
                      setTargets((t) => ({ ...t, institutionalFallback: Boolean(v) }))
                    }
                  />
                  <span>
                    Institutional fallback
                    <span className="block text-xs text-muted-foreground">
                      When no named person is found, save the company as &ldquo;Direction - Company&rdquo; so it stays
                      contactable by phone / published mailbox. Never creates an email address.
                    </span>
                  </span>
                </label>
                <Label className="block pt-2">Optional checks (all off by default)</Label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={targets.creditSaver}
                    onCheckedChange={(v) => setTargets((t) => ({ ...t, creditSaver: Boolean(v) }))}
                  />
                  <span>
                    Save Serper credits
                    <span className="block text-xs text-muted-foreground">
                      A Facebook / Instagram / LinkedIn search that found nothing for 12 companies in a row is skipped
                      for the next 40 companies, then tried again. Websites and Maps are searched as usual.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={targets.chainGuard}
                    onCheckedChange={(v) => setTargets((t) => ({ ...t, chainGuard: Boolean(v) }))}
                  />
                  <span>
                    Chain / franchise guard
                    <span className="block text-xs text-muted-foreground">
                      A chain&rsquo;s website (Subway, Jean Coutu, RE/MAX…) is not taken as a franchise&rsquo;s own
                      site, and a website already saved for 2 or more other companies is kept only when it carries this
                      company&rsquo;s name. A website from your file is always kept.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={targets.preferMainMailbox}
                    onCheckedChange={(v) => setTargets((t) => ({ ...t, preferMainMailbox: Boolean(v) }))}
                  />
                  <span>
                    Prefer the company&rsquo;s main mailbox
                    <span className="block text-xs text-muted-foreground">
                      For big and multinational companies: when the address found belongs to a staff member who is not
                      the named executive (often in another office or country), the company&rsquo;s own info@ /
                      contact@ is used instead, if it is just as confirmed.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={targets.skipNumbered}
                    onCheckedChange={(v) => setTargets((t) => ({ ...t, skipNumbered: Boolean(v) }))}
                  />
                  <span>
                    Skip numbered companies
                    <span className="block text-xs text-muted-foreground">
                      &ldquo;9123-4567 Québec inc.&rdquo; with no trade name, website or email in the file is saved
                      as not found without searching, so no credits are spent on it.
                    </span>
                  </span>
                </label>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="sites">Specific websites to search (optional)</Label>
              <Textarea
                id="sites"
                rows={3}
                placeholder={"b2bhint.com\nopencorporates.com\npagesjaunes.ca"}
                value={customSites}
                onChange={(e) => setCustomSites(e.target.value)}
                maxLength={500}
              />
              <p className="text-xs text-muted-foreground">
                One domain per line (max 12). Each one is searched with the company name / NEQ and
                its matching pages are crawled thoroughly.
              </p>
            </div>

            <div className="space-y-3">
              <Label>OSINT sources</Label>
              <div className="grid gap-2 sm:grid-cols-2">
                {OSINT_SOURCES.map((s) => (
                  <label key={s.key} className="flex items-start gap-2 text-sm">
                    <Checkbox
                      className="mt-0.5"
                      checked={targets[s.key]}
                      onCheckedChange={(v) => setTargets((t) => ({ ...t, [s.key]: Boolean(v) }))}
                    />
                    <span>
                      {s.label}
                      <span className="block text-xs text-muted-foreground">{s.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="research-mode">Research mode</Label>
              <Select
                value={targets.skipOsint ? "ai_only" : targets.useAiFallback ? "osint_ai" : "osint_only"}
                onValueChange={(v) =>
                  setTargets((t) => ({
                    ...t,
                    skipOsint: v === "ai_only",
                    useAiFallback: v !== "osint_only",
                  }))
                }
              >
                <SelectTrigger id="research-mode" className="w-full sm:w-[320px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="osint_ai">OSINT first, AI when needed (recommended)</SelectItem>
                  <SelectItem value="ai_only">AI only — no crawling</SelectItem>
                  <SelectItem value="osint_only">OSINT only — never call AI</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {targets.skipOsint
                  ? "Fastest and cheapest per row: no scraping, the AI agent answers directly with a compact prompt."
                  : targets.useAiFallback
                    ? "Crawls first, then escalates to the AI agent based on the threshold below."
                    : "Pure OSINT — no AI tokens are used at all."}
              </p>
            </div>

            <div className="space-y-2">

              <Label htmlFor="ai-threshold">Call the AI agent when…</Label>
              <Select
                value={String(targets.aiFallbackMinScore)}
                onValueChange={(v) => setTargets((t) => ({ ...t, aiFallbackMinScore: Number(v) }))}
                disabled={!targets.useAiFallback}
              >
                <SelectTrigger id="ai-threshold" className="w-full sm:w-[320px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {AI_FALLBACK_THRESHOLDS.map((o) => (
                    <SelectItem key={o.value} value={String(o.value)}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {targets.useAiFallback
                  ? (AI_FALLBACK_THRESHOLDS.find((o) => o.value === targets.aiFallbackMinScore)?.hint ??
                    "")
                  : "AI fallback is turned off in OSINT sources — records stay OSINT-only."}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="ai-unavailable">If the AI is unavailable (key refused / no credits)…</Label>
              <Select
                value={targets.aiUnavailable}
                onValueChange={(v) =>
                  setTargets((t) => ({ ...t, aiUnavailable: v as "auto" | "save" | "skip" }))
                }
                disabled={!targets.useAiFallback}
              >
                <SelectTrigger id="ai-unavailable" className="w-full sm:w-[320px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Let the system decide (recommended)</SelectItem>
                  <SelectItem value="save">Always keep the OSINT result</SelectItem>
                  <SelectItem value="skip">Keep nothing — mark the record failed</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {targets.aiUnavailable === "save"
                  ? "Every record keeps what OSINT found, even without an email. Each one says whether it is ready for outreach."
                  : targets.aiUnavailable === "skip"
                    ? "Records that needed the AI fail at once (no retries), with a note of what OSINT found and why it was not kept."
                    : "Keeps the OSINT result when it has an email, or a phone with a website or map listing; otherwise the record fails with a note of what was found."}
              </p>
            </div>

            <div className="space-y-3">
              <Label>Execution targets</Label>
              <div className="flex flex-wrap gap-5">
                {(["email", "phone", "domain"] as const).map((key) => (
                  <label key={key} className="flex items-center gap-2 text-sm capitalize">
                    <Checkbox
                      checked={targets[key]}
                      onCheckedChange={(v) => setTargets((t) => ({ ...t, [key]: Boolean(v) }))}
                    />
                    {key === "email" ? "Executive email" : key === "phone" ? "Phone" : "Domain match"}
                  </label>
                ))}
              </div>
            </div>

            {uploadPct !== null ? (
              <div className="space-y-2">
                <Progress value={uploadPct} />
                <p className="text-xs text-muted-foreground">Queueing rows… {uploadPct}%</p>
              </div>
            ) : null}

            <Button
              className="w-full"
              disabled={!rows.length || selected === 0 || launch.isPending || checkingDupes}
              onClick={() => void preflight()}
            >
              {launch.isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Upload className="mr-2 h-4 w-4" />
              )}
              Start batch execution ({selected.toLocaleString()} rows)
            </Button>
            <p className="text-xs text-muted-foreground">
              Large files are queued in chunks and processed in small bounded batches, so an
              18,000-row file runs safely and keeps going even if you close this tab.
            </p>
          </CardContent>
        </Card>

        {showRecent ? (
        <Card className="min-w-0 self-start lg:sticky lg:top-4 lg:flex lg:max-h-[calc(100vh-2rem)] lg:flex-col">
          <CardHeader className="shrink-0">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-base">
                Recent batches{(jobs ?? []).length ? ` (${(jobs ?? []).length})` : ""}
              </CardTitle>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => toggleRecent(false)}
                aria-expanded={true}
                title="Hide this panel and give the page its full width"
              >
                <PanelRightClose className="mr-1 h-4 w-4" />
                Hide
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3 lg:min-h-0 lg:overflow-y-auto">
            {(jobs ?? []).length === 0 ? (
              <p className="text-sm text-muted-foreground">No batches yet.</p>
            ) : (
              (jobs as any[]).map((job) => {
                const pct = job.total_rows ? Math.round((job.processed_rows / job.total_rows) * 100) : 0;
                return (
                  <div key={job.id} className="rounded-lg border border-border p-3">
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        title={job.name}
                        to="/jobs/$jobId"
                        params={{ jobId: job.id }}
                        className="min-w-0 flex-1 truncate text-sm font-medium hover:underline"
                      >
                        {job.name}
                      </Link>
                      <Badge variant={job.status === "completed" ? "secondary" : "default"}>
                        {job.status}
                      </Badge>
                      <BatchDownloadMenu job={job} variant="icon" />
                      <button
                        aria-label="Delete batch"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={async () => {
                          await remove({ data: { job_id: job.id } });
                          queryClient.invalidateQueries({ queryKey: ["jobs"] });
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                    <Progress className="mt-2" value={pct} />
                    <p className="mt-1 text-xs text-muted-foreground">
                      {job.processed_rows}/{job.total_rows} · {job.valid_emails} verified
                    </p>
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
        ) : null}
      </div>
      <RunnerPanel />
      <AlertDialog open={dupes !== null} onOpenChange={(o) => !o && setDupes(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {dupes?.count === 1
                ? "This row was already checked"
                : `${dupes?.count ?? 0} of these rows were already checked`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              Tick the ones you want to skip. Unticked rows will be checked again and their old data
              replaced.
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border border-border p-2">
            {(dupes?.items ?? []).map((item) => (
              <label
                key={item.key}
                className="flex items-start gap-2 rounded px-1 py-1 text-sm hover:bg-accent/40"
              >
                <Checkbox
                  className="mt-0.5"
                  checked={skipSet.has(item.key)}
                  onCheckedChange={(v) =>
                    setSkipSet((prev) => {
                      const next = new Set(prev);
                      if (v) next.add(item.key);
                      else next.delete(item.key);
                      return next;
                    })
                  }
                />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
              </label>
            ))}
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{skipSet.size} selected to skip</span>
            <div className="flex gap-3">
              <button
                type="button"
                className="underline"
                onClick={() => setSkipSet(new Set((dupes?.items ?? []).map((i) => i.key)))}
              >
                Select all
              </button>
              <button type="button" className="underline" onClick={() => setSkipSet(new Set())}>
                Clear
              </button>
            </div>
          </div>

          <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
            <AlertDialogCancel disabled={launch.isPending}>Cancel</AlertDialogCancel>
            <Button
              variant="outline"
              disabled={launch.isPending}
              onClick={() => {
                const keys = (dupes?.items ?? []).map((i) => i.key);
                setDupes(null);
                launch.mutate({ skip: keys });
              }}
            >
              Skip all already checked
            </Button>
            <Button
              variant="outline"
              disabled={launch.isPending || skipSet.size === 0}
              onClick={() => {
                const keys = [...skipSet];
                setDupes(null);
                launch.mutate({ skip: keys });
              }}
            >
              Skip selected ({skipSet.size})
            </Button>
            <AlertDialogAction
              disabled={launch.isPending}
              onClick={(e) => {
                e.preventDefault();
                setDupes(null);
                launch.mutate({ skip: [] });
              }}
            >
              Check all again & replace
            </AlertDialogAction>
          </AlertDialogFooter>

        </AlertDialogContent>
      </AlertDialog>

    </AppShell>
  );
}
