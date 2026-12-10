import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Check, Copy, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AI_ANSWER_FORMAT,
  DEFAULT_AI_PROMPT,
  MAX_AI_PROMPT_CHARS,
  MAX_AI_PROMPTS,
  type SavedAiPrompt,
} from "@/lib/ai-prompt";
import { getAiPrompts, saveAiPrompts } from "@/lib/jobs.functions";

const BUILT_IN = "__built_in__";

function newId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Settings card: the instructions sent to the AI model. The built-in prompt is
 * always there (read-only); the user can keep up to MAX_AI_PROMPTS of their own
 * and mark one active. New batches take the active one.
 */
export function AiPromptsCard() {
  const qc = useQueryClient();
  const fetchPrompts = useServerFn(getAiPrompts);
  const savePrompts = useServerFn(saveAiPrompts);
  const { data, isLoading } = useQuery({ queryKey: ["ai-prompts"], queryFn: () => fetchPrompts() });

  const [prompts, setPrompts] = useState<SavedAiPrompt[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>(BUILT_IN);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!data) return;
    setPrompts(data.prompts);
    setActiveId(data.activeId);
    setSelected(data.activeId ?? BUILT_IN);
    setDirty(false);
  }, [data]);

  const current = prompts.find((p) => p.id === selected) ?? null;
  const full = prompts.length >= MAX_AI_PROMPTS;

  const update = (patch: Partial<SavedAiPrompt>) => {
    setPrompts((list) => list.map((p) => (p.id === selected ? { ...p, ...patch } : p)));
    setDirty(true);
  };

  const addPrompt = (body: string, name: string) => {
    if (full) {
      toast.error(`At most ${MAX_AI_PROMPTS} prompts — delete one first.`);
      return;
    }
    const p = { id: newId(), name, body };
    setPrompts((list) => [...list, p]);
    setSelected(p.id);
    setDirty(true);
  };

  const remove = (id: string) => {
    setPrompts((list) => list.filter((p) => p.id !== id));
    if (activeId === id) setActiveId(null);
    setSelected(BUILT_IN);
    setDirty(true);
  };

  async function onSave(nextActive: string | null = activeId) {
    setSaving(true);
    try {
      const res = await savePrompts({ data: { prompts, activeId: nextActive } });
      setActiveId(res.activeId);
      setDirty(false);
      await qc.invalidateQueries({ queryKey: ["ai-prompts"] });
      toast.success("AI prompts saved — new batches use the active one");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const activeName = activeId
    ? (prompts.find((p) => p.id === activeId)?.name ?? "custom")
    : "Built-in";

  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle className="text-base">AI prompt</CardTitle>
        <CardDescription>
          The instructions sent to the AI model when OSINT does not find a corroborated email. Keep
          up to {MAX_AI_PROMPTS} versions of your own and mark one active; new batches use the
          active one (a running batch keeps the prompt it started with). Active now:{" "}
          <b className="text-foreground">{activeName}</b>.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {data && !data.available ? (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
            One-time setup missing: run supabase/migrations/20261210120000_user_ai_prompts.sql in
            the Supabase SQL editor. Until then every batch uses the built-in prompt.
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {[{ id: BUILT_IN, name: "Built-in" }, ...prompts].map((p) => {
            const isActive = p.id === BUILT_IN ? activeId === null : activeId === p.id;
            return (
              <Button
                key={p.id}
                type="button"
                size="sm"
                variant={selected === p.id ? "default" : "outline"}
                onClick={() => setSelected(p.id)}
              >
                {p.name}
                {isActive ? (
                  <Badge variant="secondary" className="ml-2">
                    active
                  </Badge>
                ) : null}
              </Button>
            );
          })}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={full || isLoading}
            onClick={() => addPrompt(DEFAULT_AI_PROMPT, `My prompt ${prompts.length + 1}`)}
          >
            <Plus className="mr-1 h-4 w-4" /> New ({prompts.length}/{MAX_AI_PROMPTS})
          </Button>
        </div>

        {current ? (
          <div className="space-y-2">
            <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
              <div className="space-y-1">
                <Label className="text-xs">Name</Label>
                <Input
                  value={current.name}
                  maxLength={80}
                  onChange={(e) => update({ name: e.target.value })}
                />
              </div>
              <div className="flex items-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => addPrompt(current.body, `${current.name} (copy)`)}
                  disabled={full}
                >
                  <Copy className="mr-1 h-4 w-4" /> Duplicate
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => remove(current.id)}
                >
                  <Trash2 className="mr-1 h-4 w-4" /> Delete
                </Button>
              </div>
            </div>
            <Textarea
              value={current.body}
              rows={16}
              maxLength={MAX_AI_PROMPT_CHARS}
              className="font-mono text-xs"
              onChange={(e) => update({ body: e.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              {current.body.length.toLocaleString()} / {MAX_AI_PROMPT_CHARS.toLocaleString()}{" "}
              characters
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            <Textarea value={DEFAULT_AI_PROMPT} rows={16} readOnly className="font-mono text-xs" />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={full}
                onClick={() => addPrompt(DEFAULT_AI_PROMPT, `My prompt ${prompts.length + 1}`)}
              >
                <Copy className="mr-1 h-4 w-4" /> Copy to edit
              </Button>
              <span className="text-xs text-muted-foreground">
                The built-in prompt cannot be changed; copy it to make your own.
              </span>
            </div>
          </div>
        )}

        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            Always added at the end (the app reads the answer in this format)
          </summary>
          <pre className="mt-1 whitespace-pre-wrap rounded-md bg-muted p-2">{AI_ANSWER_FORMAT}</pre>
          <p className="mt-1">
            The company details (name, NEQ, city, live web search, scraped evidence) are sent as the
            user message. An email the model returns is kept only when it is published on a page the
            app has seen, whatever the prompt says.
          </p>
        </details>

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={saving || (selected === BUILT_IN ? activeId === null : activeId === selected)}
            onClick={() => {
              const next = selected === BUILT_IN ? null : selected;
              setActiveId(next);
              void onSave(next);
            }}
          >
            <Check className="mr-1 h-4 w-4" /> Use this prompt
          </Button>
          <Button type="button" size="sm" disabled={saving || !dirty} onClick={() => void onSave()}>
            {saving ? "Saving…" : "Save prompts"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
