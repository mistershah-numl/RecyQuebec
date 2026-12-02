import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  Database,
  Download,
  FileSpreadsheet,
  Layers,
  Loader2,
  Mail,
  MailCheck,
  MailX,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/AppShell";
import { SendEmailDialog, type EmailRecipient } from "@/components/SendEmailDialog";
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
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { fileSlug } from "@/lib/downloads";
import { listJobs } from "@/lib/jobs.functions";
import {
  addBatchToCrm,
  addCrmContacts,
  deleteCrmContacts,
  exportCrmContactsPage,
  listCrmBatches,
  listCrmContacts,
  updateCrmContact,
} from "@/lib/outreach.functions";
import Papa from "papaparse";
import * as XLSX from "xlsx";

/** Reads a CSV / Excel file into plain records. */
async function readRecords(file: File): Promise<Record<string, unknown>[]> {
  if (/\.xlsx?$/i.test(file.name)) {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array" });
    const sheet = wb.Sheets[wb.SheetNames[0] as string];
    return sheet ? XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" }) : [];
  }
  const text = await file.text();
  return Papa.parse<Record<string, unknown>>(text, { header: true, skipEmptyLines: true }).data ?? [];
}

/** Case-insensitive lookup across the record's original headers. */
function pick(record: Record<string, unknown>, names: string[]): string | null {
  for (const [k, v] of Object.entries(record)) {
    if (names.some((n) => k.trim().toLowerCase() === n)) {
      const s = String(v ?? "").trim();
      if (s) return s;
    }
  }
  return null;
}

/** Minimal "was this contact emailed" indicator — full history lives on the Outreach page. */
function SentMark({ status, at }: { status?: string | null; at?: string | null }) {
  if (!status) return <span className="text-xs text-muted-foreground">Not sent</span>;
  const failed = status === "failed";
  return (
    <span
      title={at ? new Date(at).toLocaleString() : undefined}
      className={`inline-flex items-center gap-1 text-xs ${failed ? "text-destructive" : "text-primary"}`}
    >
      {failed ? <MailX className="h-3.5 w-3.5" /> : <MailCheck className="h-3.5 w-3.5" />}
      {failed ? "Failed" : "Sent"}
    </span>
  );
}

export const Route = createFileRoute("/_authenticated/database/")({
  head: () => ({
    meta: [
      { title: "Contact Database — RECYC Contact OSINT" },
      {
        name: "description",
        content: "Your curated outreach database: saved leads from batches, manual entries and CSV imports.",
      },
      { property: "og:title", content: "Contact Database — RECYC Contact OSINT" },
      { property: "og:description", content: "Curate, import and email your verified business contacts." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: DatabasePage,
});

/** Columns the importer understands — also used for the downloadable template. */
const TEMPLATE_HEADERS = [
  "Company Name",
  "Contact Name",
  "Title",
  "Email",
  "Phone",
  "City",
  "NEQ",
  "Notes",
];

/** Filter value meaning "every contact" in the batch dropdown. */
const ALL = "__all__";

type BatchMode = "verified" | "email" | "all";
const BATCH_MODES: { value: BatchMode; label: string; hint: string }[] = [
  { value: "verified", label: "Verified emails only", hint: "Verified and MX-verified contacts that have an email" },
  { value: "email", label: "Every contact with an email", hint: "Includes unverified emails" },
  { value: "all", label: "Everything", hint: "Also phone-only / no-email contacts" },
];

type EditState = {
  id: string;
  company_name: string;
  contact_name: string;
  title: string;
  email: string;
  phone: string;
  city: string;
  domain: string;
  neq: string;
  notes: string;
};

type ConfirmState =
  | null
  | { kind: "selected" }
  | { kind: "one"; id: string; name: string }
  | { kind: "batch"; jobId: string; name: string; count: number }
  | { kind: "matching"; count: number };

function DatabasePage() {
  const fetchContacts = useServerFn(listCrmContacts);
  const fetchBatches = useServerFn(listCrmBatches);
  const fetchJobs = useServerFn(listJobs);
  const addContacts = useServerFn(addCrmContacts);
  const addBatch = useServerFn(addBatchToCrm);
  const removeContacts = useServerFn(deleteCrmContacts);
  const saveContact = useServerFn(updateCrmContact);
  const exportPage = useServerFn(exportCrmContactsPage);
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  /** ALL, "manual", or a batch id. */
  const [jobFilter, setJobFilter] = useState<string>(ALL);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const [editing, setEditing] = useState<EditState | null>(null);
  const [manual, setManual] = useState({ company_name: "", contact_name: "", title: "", email: "", phone: "", city: "" });
  const [batchToAdd, setBatchToAdd] = useState<string>("");
  const [batchMode, setBatchMode] = useState<BatchMode>("verified");
  const [addingBatch, setAddingBatch] = useState<string | null>(null);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(id);
  }, [search]);
  useEffect(() => {
    setPage(0);
    setSelected([]);
  }, [debouncedSearch, jobFilter, pageSize]);

  const filter = { search: debouncedSearch, ...(jobFilter === ALL ? {} : { job_id: jobFilter }) };
  const hasFilter = Boolean(debouncedSearch || jobFilter !== ALL);

  const { data, isFetching } = useQuery({
    queryKey: ["crm", debouncedSearch, jobFilter, page, pageSize],
    queryFn: () => fetchContacts({ data: { ...filter, limit: pageSize, offset: page * pageSize } }),
  });
  const { data: batches } = useQuery({ queryKey: ["crm-batches"], queryFn: () => fetchBatches() });
  const { data: jobs } = useQuery({ queryKey: ["jobs"], queryFn: () => fetchJobs() });

  const rows: any[] = data?.rows ?? [];
  const total = data?.count ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const allSelected = rows.length > 0 && rows.every((r) => selected.includes(r.id));
  const batchList: any[] = batches?.batches ?? [];
  const totalSaved = batchList.reduce((n, b) => n + (b.count ?? 0), 0);
  const currentBatch = batchList.find((b) => (b.job_id ?? "manual") === jobFilter) ?? null;
  const filterLabel =
    jobFilter === ALL ? "All contacts" : currentBatch?.name ?? (jobFilter === "manual" ? "Manual / imported" : "Batch");

  async function refresh() {
    setSelected([]);
    await queryClient.invalidateQueries({ queryKey: ["crm"] });
    await queryClient.invalidateQueries({ queryKey: ["crm-batches"] });
  }

  async function addManual() {
    if (!manual.company_name.trim()) {
      toast.error("Company name is required.");
      return;
    }
    setBusy(true);
    try {
      const res: any = await addContacts({ data: { contacts: [manual], source: "manual" } });
      toast.success(res.inserted ? "Contact added." : "That email is already in your database.");
      setManual({ company_name: "", contact_name: "", title: "", email: "", phone: "", city: "" });
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function importFile(file: File) {
    setBusy(true);
    try {
      const records = await readRecords(file);
      const contacts = records
        .map((rec) => ({
          company_name: pick(rec, ["company name", "company", "nom", "entreprise", "nom de l'entreprise"]) ?? "",
          neq: pick(rec, ["neq"]),
          city: pick(rec, ["city", "ville"]),
          email: pick(rec, ["email", "courriel", "e-mail"]),
          phone: pick(rec, ["phone", "telephone", "téléphone", "tel"]),
          contact_name: pick(rec, ["contact name", "name", "contact", "executive name"]),
          title: pick(rec, ["title", "titre", "poste"]),
          notes: pick(rec, ["notes", "note"]),
          extra: rec as Record<string, unknown>,
        }))
        .filter((c) => c.company_name);
      if (!contacts.length) throw new Error("No rows with a company name were found in that file.");
      // The server accepts 5,000 per call — send large files in chunks.
      let inserted = 0;
      let skipped = 0;
      for (let i = 0; i < contacts.length; i += 2000) {
        const res: any = await addContacts({ data: { contacts: contacts.slice(i, i + 2000), source: "import" } });
        inserted += res.inserted ?? 0;
        skipped += res.skipped ?? 0;
      }
      toast.success(`${inserted} contact(s) imported${skipped ? `, ${skipped} duplicate(s) skipped` : ""}.`);
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  /** Copies a batch's enrichment results into the database, page by page. */
  async function addWholeBatch(jobId: string, mode: BatchMode) {
    const job = ((jobs ?? []) as any[]).find((j) => j.id === jobId);
    setAddingBatch(jobId);
    const id = toast.loading("Adding batch contacts…");
    try {
      let offset: number | null = 0;
      let inserted = 0;
      let skipped = 0;
      while (offset !== null) {
        const res: { inserted: number; skipped: number; next_offset: number | null } = await addBatch({
          data: { job_id: jobId, mode, offset },
        });
        inserted += res.inserted;
        skipped += res.skipped;
        offset = res.next_offset;
        toast.loading(`Adding batch contacts… ${inserted.toLocaleString()} added`, { id });
      }
      if (!inserted && !skipped) {
        toast.info(
          mode === "verified"
            ? "This batch has no verified contacts with an email. Try “Every contact with an email”."
            : "This batch has no matching contacts yet.",
          { id },
        );
      } else {
        toast.success(
          `${inserted.toLocaleString()} contact(s) from “${job?.name ?? "batch"}” added${skipped ? ` · ${skipped.toLocaleString()} already in your database (skipped)` : ""}.`,
          { id },
        );
      }
      await refresh();
    } catch (e) {
      toast.error((e as Error).message, { id });
    } finally {
      setAddingBatch(null);
    }
  }

  function downloadFile(name: string, csv: string) {
    const url = URL.createObjectURL(new Blob(["﻿", csv], { type: "text/csv;charset=utf-8;" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function downloadTemplate() {
    const csv = Papa.unparse({
      fields: TEMPLATE_HEADERS,
      data: [
        ["Recyc Metal Inc.", "Marie Tremblay", "Directrice", "marie@recycmetal.ca", "514-555-0134", "Montréal", "1234567890", "Met at trade show"],
      ],
    });
    downloadFile("contact-import-template.csv", csv);
  }

  /** Every contact matching the current search / batch filter — no row cap. */
  async function exportContacts() {
    setExporting(true);
    const id = toast.loading("Preparing export…");
    try {
      const all: Record<string, string>[] = [];
      const seen = new Set<string>();
      let offset: number | null = 0;
      while (offset !== null) {
        const res: { rows: Record<string, string>[]; next_offset: number | null } = await exportPage({
          data: { ...filter, offset },
        });
        for (const r of res.rows) {
          if (seen.has(r["id"]!)) continue;
          seen.add(r["id"]!);
          const { id: _id, ...rest } = r;
          all.push(rest);
        }
        offset = res.next_offset;
        toast.loading(`Preparing export… ${all.length.toLocaleString()}`, { id });
      }
      if (!all.length) throw new Error("There are no contacts to export.");
      const base = jobFilter === ALL ? "contacts" : `contacts_${fileSlug(filterLabel)}`;
      downloadFile(`${base}-${new Date().toISOString().slice(0, 10)}.csv`, Papa.unparse(all));
      toast.success(`${all.length.toLocaleString()} contact(s) exported.`, { id });
    } catch (e) {
      toast.error((e as Error).message, { id });
    } finally {
      setExporting(false);
    }
  }

  async function runDelete() {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.kind === "selected") await removeContacts({ data: { ids: selected } });
      else if (confirm.kind === "one") await removeContacts({ data: { ids: [confirm.id] } });
      else if (confirm.kind === "batch")
        await removeContacts({ data: { job_id: confirm.jobId === "manual" ? null : confirm.jobId } });
      else await removeContacts({ data: { filter } });
      toast.success("Contacts removed from your database.");
      if (confirm.kind === "batch" && jobFilter === confirm.jobId) setJobFilter(ALL);
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  }

  async function saveEdit() {
    if (!editing) return;
    setBusy(true);
    try {
      const { id, ...fields } = editing;
      await saveContact({ data: { id, ...fields } });
      toast.success("Contact updated.");
      setEditing(null);
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function startEdit(c: any) {
    setEditing({
      id: c.id,
      company_name: c.company_name ?? "",
      contact_name: c.contact_name ?? "",
      title: c.title ?? "",
      email: c.email ?? "",
      phone: c.phone ?? "",
      city: c.city ?? "",
      domain: c.domain ?? "",
      neq: c.neq ?? "",
      notes: c.notes ?? "",
    });
  }

  const recipients: EmailRecipient[] = rows
    .filter((r) => selected.includes(r.id))
    .map((r) => ({
      email: r.email,
      company_name: r.company_name,
      contact_name: r.contact_name,
      title: r.title,
      phone: r.phone,
      city: r.city,
      domain: r.domain,
      crm_contact_id: r.id,
      job_id: r.source_job_id,
    }));

  const confirmTitle =
    confirm?.kind === "batch"
      ? `Delete the “${confirm.name}” contacts?`
      : confirm?.kind === "one"
        ? `Delete ${confirm.name}?`
        : confirm?.kind === "matching"
          ? `Delete all ${confirm.count.toLocaleString()} matching contact(s)?`
          : `Delete ${selected.length} contact(s)?`;
  const confirmText =
    confirm?.kind === "batch"
      ? `This removes ${confirm.count.toLocaleString()} contact(s) that came from this batch from your contact database. The batch itself, its logs and its results on the Verified Contacts page are kept, so you can add them again later.`
      : confirm?.kind === "matching"
        ? `This removes every contact matching “${filterLabel}”${debouncedSearch ? ` and the search “${debouncedSearch}”` : ""} from your contact database. Batch results on the Verified Contacts page are kept.`
        : "This permanently removes the contact(s) from your database. Batch results on the Verified Contacts page are kept.";

  return (
    <AppShell
      title="Contact Database"
      description={`${totalSaved.toLocaleString()} saved contacts${hasFilter ? ` · ${total.toLocaleString()} shown with current filters` : ""}`}
      actions={
        <div className="flex flex-wrap gap-2">
          {selected.length > 0 ? (
            <>
              <Button onClick={() => setEmailOpen(true)}>
                <Mail className="mr-2 h-4 w-4" /> Email {selected.length}
              </Button>
              <Button variant="destructive" onClick={() => setConfirm({ kind: "selected" })}>
                <Trash2 className="mr-2 h-4 w-4" /> Delete {selected.length}
              </Button>
            </>
          ) : null}
          <Button variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
            <Upload className="mr-2 h-4 w-4" /> Import
          </Button>
          <Button variant="outline" disabled={exporting || total === 0} onClick={() => void exportContacts()}>
            {exporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
            {hasFilter ? `Export ${total.toLocaleString()} shown` : "Export all"}
          </Button>
        </div>
      }
    >
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Add contacts</CardTitle>
            <CardDescription>
              Copy a whole batch, type a contact by hand or import a CSV / Excel file. Email addresses already in your
              database are skipped automatically.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Tabs defaultValue="batch">
              <TabsList>
                <TabsTrigger value="batch">From a batch</TabsTrigger>
                <TabsTrigger value="manual">Enter manually</TabsTrigger>
                <TabsTrigger value="import">Import file</TabsTrigger>
              </TabsList>

              <TabsContent value="batch" className="mt-4 space-y-4">
                <div className="grid gap-3 sm:grid-cols-[2fr_1.3fr_auto] sm:items-end">
                  <div className="space-y-2">
                    <Label>Batch</Label>
                    <Select value={batchToAdd} onValueChange={setBatchToAdd}>
                      <SelectTrigger>
                        <SelectValue placeholder="Choose a batch…" />
                      </SelectTrigger>
                      <SelectContent>
                        {((jobs ?? []) as any[]).map((j) => {
                          const saved = batchList.find((b) => b.job_id === j.id)?.count ?? 0;
                          return (
                            <SelectItem key={j.id} value={j.id}>
                              <span className="block max-w-[26rem] truncate">
                                {j.name} · {j.valid_emails ?? 0} verified · {new Date(j.created_at).toLocaleDateString()}
                                {saved ? ` · ${saved} already saved` : ""}
                              </span>
                            </SelectItem>
                          );
                        })}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label>Which contacts</Label>
                    <Select value={batchMode} onValueChange={(v) => setBatchMode(v as BatchMode)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {BATCH_MODES.map((m) => (
                          <SelectItem key={m.value} value={m.value}>
                            {m.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <Button
                    disabled={!batchToAdd || addingBatch !== null}
                    onClick={() => void addWholeBatch(batchToAdd, batchMode)}
                  >
                    {addingBatch ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Layers className="mr-2 h-4 w-4" />}
                    Add this batch
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  {BATCH_MODES.find((m) => m.value === batchMode)?.hint}. Works for running, paused and finished
                  batches; adding the same batch again only adds contacts that are not saved yet.
                </p>
              </TabsContent>

              <TabsContent value="manual" className="mt-4 space-y-4">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {([
                    ["company_name", "Company name *"],
                    ["contact_name", "Contact name"],
                    ["title", "Title"],
                    ["email", "Email"],
                    ["phone", "Phone"],
                    ["city", "City"],
                  ] as const).map(([key, label]) => (
                    <div key={key} className="space-y-2">
                      <Label htmlFor={`m_${key}`}>{label}</Label>
                      <Input
                        id={`m_${key}`}
                        value={manual[key]}
                        maxLength={200}
                        onChange={(e) => setManual((m) => ({ ...m, [key]: e.target.value }))}
                      />
                    </div>
                  ))}
                </div>
                <Button onClick={addManual} disabled={busy}>
                  <Plus className="mr-2 h-4 w-4" /> Add to database
                </Button>
              </TabsContent>

              <TabsContent value="import" className="mt-4 space-y-3">
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
                    <Upload className="mr-2 h-4 w-4" /> Choose CSV / Excel file
                  </Button>
                  <Button variant="secondary" onClick={downloadTemplate}>
                    <FileSpreadsheet className="mr-2 h-4 w-4" /> Download template
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Start from the template: {TEMPLATE_HEADERS.join(", ")}. Company name is required; every other
                  column you keep in the file is stored alongside the contact.
                </p>
              </TabsContent>
            </Tabs>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void importFile(f);
              }}
            />
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-4 pt-6">
            <div className="flex flex-wrap gap-2">
              <div className="relative min-w-56 flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="pl-9"
                  placeholder="Search company, contact, email or NEQ…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  maxLength={120}
                />
              </div>
              <Select value={jobFilter} onValueChange={setJobFilter}>
                <SelectTrigger className="w-72">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL}>All contacts ({totalSaved.toLocaleString()})</SelectItem>
                  {batchList.map((b) => (
                    <SelectItem key={b.job_id ?? "manual"} value={b.job_id ?? "manual"}>
                      <span className="block max-w-[16rem] truncate">
                        {b.name} ({b.count.toLocaleString()})
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={String(pageSize)} onValueChange={(v) => setPageSize(Number(v))}>
                <SelectTrigger className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[25, 50, 100, 200].map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {n} per page
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Actions for the batch / filter currently selected */}
            {hasFilter ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-sm">
                <span className="min-w-0 truncate">
                  <span className="font-medium">{filterLabel}</span>
                  {debouncedSearch ? <span className="text-muted-foreground"> · search “{debouncedSearch}”</span> : null}
                  <span className="text-muted-foreground"> · {total.toLocaleString()} contact(s)</span>
                </span>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={exporting || total === 0} onClick={() => void exportContacts()}>
                    <Download className="mr-2 h-4 w-4" /> Export these
                  </Button>
                  {jobFilter !== ALL && !debouncedSearch ? (
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={total === 0}
                      onClick={() =>
                        setConfirm({ kind: "batch", jobId: jobFilter, name: filterLabel, count: currentBatch?.count ?? total })
                      }
                    >
                      <Trash2 className="mr-2 h-4 w-4" /> Delete this batch's contacts
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={total === 0}
                      onClick={() => setConfirm({ kind: "matching", count: total })}
                    >
                      <Trash2 className="mr-2 h-4 w-4" /> Delete all matching
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setSearch("");
                      setJobFilter(ALL);
                    }}
                  >
                    Clear filters
                  </Button>
                </div>
              </div>
            ) : null}

            {/* Mobile cards */}
            <div className="space-y-3 md:hidden">
              {rows.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  <Database className="mx-auto mb-2 h-6 w-6" />
                  {hasFilter ? "No contacts match these filters." : "No saved contacts yet."}
                </p>
              ) : (
                rows.map((c) => (
                  <div key={c.id} className="flex gap-3 rounded-lg border border-border p-4">
                    <Checkbox
                      checked={selected.includes(c.id)}
                      onCheckedChange={(v) =>
                        setSelected((p) => (v ? [...new Set([...p, c.id])] : p.filter((x) => x !== c.id)))
                      }
                      aria-label={`Select ${c.company_name}`}
                    />
                    <div className="min-w-0 flex-1 text-sm">
                      <p className="break-words font-medium">{c.company_name}</p>
                      <p className="text-muted-foreground">{c.contact_name || "—"}</p>
                      <p className="break-all font-mono text-xs">{c.email || "no email"}</p>
                      <p className="text-xs text-muted-foreground">{c.phone || ""}</p>
                      <div className="mt-2 flex gap-3">
                        <button type="button" className="text-xs underline" onClick={() => startEdit(c)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          className="text-xs text-destructive underline"
                          onClick={() => setConfirm({ kind: "one", id: c.id, name: c.company_name })}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Desktop table */}
            <div className="hidden overflow-x-auto md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={allSelected}
                        onCheckedChange={(v) => {
                          const ids = rows.map((r) => r.id);
                          setSelected((p) => (v ? [...new Set([...p, ...ids])] : p.filter((x) => !ids.includes(x))));
                        }}
                        aria-label="Select page"
                      />
                    </TableHead>
                    <TableHead>Company</TableHead>
                    <TableHead>Contact</TableHead>
                    <TableHead>Title</TableHead>
                    <TableHead>Email</TableHead>
                    <TableHead>Phone</TableHead>
                    <TableHead>City</TableHead>
                    <TableHead>Email sent</TableHead>
                    <TableHead>Source</TableHead>
                    <TableHead className="w-20 text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={10} className="py-10 text-center text-sm text-muted-foreground">
                        {hasFilter
                          ? "No contacts match these filters."
                          : "No saved contacts yet. Add a batch above, or add them from Verified Contacts, manually, or by import."}
                      </TableCell>
                    </TableRow>
                  ) : (
                    rows.map((c) => (
                      <TableRow key={c.id}>
                        <TableCell>
                          <Checkbox
                            checked={selected.includes(c.id)}
                            onCheckedChange={(v) =>
                              setSelected((p) => (v ? [...new Set([...p, c.id])] : p.filter((x) => x !== c.id)))
                            }
                            aria-label={`Select ${c.company_name}`}
                          />
                        </TableCell>
                        <TableCell className="max-w-56 break-words">
                          {c.company_name}
                          {c.notes ? (
                            <span className="block truncate text-xs text-muted-foreground" title={c.notes}>
                              {c.notes}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>{c.contact_name || "—"}</TableCell>
                        <TableCell>{c.title || "—"}</TableCell>
                        <TableCell className="font-mono text-xs">{c.email || "—"}</TableCell>
                        <TableCell>{c.phone || "—"}</TableCell>
                        <TableCell>{c.city || "—"}</TableCell>
                        <TableCell>
                          <SentMark status={c.last_send_status} at={c.last_sent_at} />
                        </TableCell>
                        <TableCell className="max-w-40 truncate text-xs text-muted-foreground" title={c.source ?? ""}>
                          {c.source || "—"}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              aria-label={`Edit ${c.company_name}`}
                              className="text-muted-foreground hover:text-foreground"
                              onClick={() => startEdit(c)}
                            >
                              <Pencil className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete ${c.company_name}`}
                              className="text-muted-foreground hover:text-destructive"
                              onClick={() => setConfirm({ kind: "one", id: c.id, name: c.company_name })}
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                {isFetching ? "Loading… · " : ""}Page {page + 1} of {pageCount} · {total.toLocaleString()} contact(s)
                {selected.length > 0 && ` · ${selected.length} selected`}
              </p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(0)}>
                  First
                </Button>
                <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                  Previous
                </Button>
                <Button variant="outline" size="sm" disabled={page + 1 >= pageCount} onClick={() => setPage((p) => p + 1)}>
                  Next
                </Button>
                <Button variant="outline" size="sm" disabled={page + 1 >= pageCount} onClick={() => setPage(pageCount - 1)}>
                  Last
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <SendEmailDialog
        open={emailOpen}
        onOpenChange={setEmailOpen}
        recipients={recipients}
        onSent={() => {
          void queryClient.invalidateQueries({ queryKey: ["email-sends"] });
          void queryClient.invalidateQueries({ queryKey: ["crm"] });
        }}
      />

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit contact</DialogTitle>
            <DialogDescription>Changes are saved to your contact database only.</DialogDescription>
          </DialogHeader>
          {editing ? (
            <div className="grid gap-3 sm:grid-cols-2">
              {([
                ["company_name", "Company name *"],
                ["contact_name", "Contact name"],
                ["title", "Title"],
                ["email", "Email"],
                ["phone", "Phone"],
                ["city", "City"],
                ["domain", "Website domain"],
                ["neq", "NEQ"],
              ] as const).map(([key, label]) => (
                <div key={key} className="space-y-1.5">
                  <Label htmlFor={`e_${key}`}>{label}</Label>
                  <Input
                    id={`e_${key}`}
                    value={editing[key]}
                    maxLength={300}
                    onChange={(e) => setEditing((s) => (s ? { ...s, [key]: e.target.value } : s))}
                  />
                </div>
              ))}
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="e_notes">Notes</Label>
                <Textarea
                  id="e_notes"
                  rows={3}
                  value={editing.notes}
                  maxLength={4000}
                  onChange={(e) => setEditing((s) => (s ? { ...s, notes: e.target.value } : s))}
                />
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={() => void saveEdit()} disabled={busy || !editing?.company_name.trim()}>
              {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>{confirmText}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void runDelete();
              }}
            >
              {busy ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  );
}
