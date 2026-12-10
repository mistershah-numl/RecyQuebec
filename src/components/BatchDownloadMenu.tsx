import { Download, FileSpreadsheet, FileText, Loader2, Package, Table, Users } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { downloadBatch } from "@/lib/downloads";
import { downloadResultsSheet, fillOriginalFile, type ResultsJob } from "@/lib/results-sheet";

type Props = {
  job: (Parameters<typeof downloadBatch>[0] & ResultsJob) | null | undefined;
  /** "icon" = compact button for lists; "full" = labelled button for page headers. */
  variant?: "icon" | "full";
};

/**
 * Download menu for one batch, whatever its status (running, paused, stopped
 * or completed): contacts + logs together, contacts only (CSV) or logs only
 * (TXT audit file of every record and every worker step).
 */
export function BatchDownloadMenu({ job, variant = "full" }: Props) {
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function results(file?: File) {
    if (!job) return;
    setBusy(true);
    const id = toast.loading("Preparing your sheet…");
    try {
      if (file) {
        const res = await fillOriginalFile(job, file, (m) => toast.loading(m, { id }));
        toast.success(
          `${res.lines.toLocaleString()} lines written · ${res.matched.toLocaleString()} matched to this batch · ${res.found.toLocaleString()} with an email found`,
          { id },
        );
      } else {
        const res = await downloadResultsSheet(job, (m) => toast.loading(m, { id }));
        toast.success(`${res.rows.toLocaleString()} companies written · ${res.found.toLocaleString()} with an email found`, { id });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Download failed.", { id });
    } finally {
      setBusy(false);
    }
  }

  async function run(what: "logs" | "contacts" | "both") {
    if (!job) return;
    setBusy(true);
    const id = toast.loading("Preparing download…");
    try {
      const res = await downloadBatch(job, what, (message) => toast.loading(message, { id }));
      if (what === "contacts" && res.contacts === 0) {
        toast.info("This batch has no saved contacts yet.", { id });
      } else {
        const parts = [
          what !== "logs" ? `${res.contacts.toLocaleString()} contact(s)` : null,
          what !== "contacts" ? `${res.records.toLocaleString()} record(s), ${res.logLines.toLocaleString()} log line(s)` : null,
        ].filter(Boolean);
        toast.success(
          `Downloaded ${parts.join(" + ")}${what === "both" && res.contacts === 0 ? " (no contacts CSV: none saved yet)" : ""}`,
          { id },
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Download failed.", { id });
    } finally {
      setBusy(false);
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {variant === "icon" ? (
          <button
            type="button"
            aria-label="Download batch data"
            title="Download contacts / logs"
            disabled={!job || busy}
            className="text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          </button>
        ) : (
          <Button variant="outline" size="sm" disabled={!job || busy}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
            Download
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="text-xs">Your sheet + findings</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => void results()}>
          <Table className="mr-2 h-4 w-4" /> Results sheet: every company (CSV)
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => fileRef.current?.click()}>
          <FileSpreadsheet className="mr-2 h-4 w-4" /> Fill my original file…
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs">Download this batch</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void run("both")}>
          <Package className="mr-2 h-4 w-4" /> Contacts + logs (CSV + TXT)
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void run("contacts")}>
          <Users className="mr-2 h-4 w-4" /> Contacts only (CSV)
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void run("logs")}>
          <FileText className="mr-2 h-4 w-4" /> Full logs only (TXT)
        </DropdownMenuItem>
      </DropdownMenuContent>
      <input
        ref={fileRef}
        type="file"
        accept=".csv,.xlsx,.xls,.xlsm,.ods"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void results(f);
        }}
      />
    </DropdownMenu>
  );
}
