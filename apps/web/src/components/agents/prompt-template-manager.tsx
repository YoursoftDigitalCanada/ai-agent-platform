"use client";

import type { PromptBlockSummary, PromptPreviewResult, PromptTemplateSummary } from "@ai-agent-platform/types";
import { Button } from "@ai-agent-platform/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Eye, History, Save, Send, SlidersHorizontal, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { authApi } from "@/lib/auth-api";

const categories = ["RECEPTIONIST", "SUPPORT", "BOOKING", "SALES", "REMINDER", "REVIEW", "CALLBACK", "REENGAGEMENT"];

export function PromptTemplateManager() {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [blockDrafts, setBlockDrafts] = useState<Record<string, string>>({});

  const templates = useQuery({
    queryKey: ["prompt-templates"],
    queryFn: () => authApi.promptTemplates(),
  });
  const variables = useQuery({
    queryKey: ["prompt-variables"],
    queryFn: () => authApi.promptVariables(),
  });

  const selected = useMemo(
    () => templates.data?.find((template) => template.id === selectedId) ?? templates.data?.[0],
    [templates.data, selectedId],
  );

  useEffect(() => {
    if (!selectedId && templates.data?.[0]) setSelectedId(templates.data[0].id);
  }, [selectedId, templates.data]);

  useEffect(() => {
    if (!selected) return;
    setDraft(selected.systemPrompt);
    setBlockDrafts(Object.fromEntries(selected.blocks.map((block) => [block.id, block.content])));
  }, [selected]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["prompt-templates"] });
  const update = useMutation({
    mutationFn: () => authApi.updatePromptTemplate(selected!.id, { systemPrompt: draft }),
    onSuccess: (template) => {
      setSelectedId(template.id);
      void invalidate();
    },
  });
  const publish = useMutation({
    mutationFn: () => authApi.publishPromptTemplate(selected!.id),
    onSuccess: () => void invalidate(),
  });
  const clone = useMutation({
    mutationFn: () => authApi.clonePromptTemplate(selected!.id),
    onSuccess: (template) => {
      setSelectedId(template.id);
      void invalidate();
    },
  });
  const rollback = useMutation({
    mutationFn: (version: number) => authApi.rollbackPromptTemplate(selected!.id, version),
    onSuccess: (template) => {
      setSelectedId(template.id);
      void invalidate();
    },
  });
  const updateBlock = useMutation({
    mutationFn: (block: PromptBlockSummary) =>
      authApi.updatePromptBlock(selected!.id, block.id, { content: blockDrafts[block.id] ?? block.content }),
    onSuccess: (template) => {
      setSelectedId(template.id);
      void invalidate();
    },
  });
  const preview = useMutation({
    mutationFn: () => authApi.previewPromptTemplate(selected!.id, { systemPrompt: draft }),
  });

  if (templates.isLoading) {
    return (
      <section className="rounded-md border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950">
        <p className="text-sm text-zinc-500">Loading prompt templates…</p>
      </section>
    );
  }

  if (templates.error || !selected) {
    return (
      <section className="rounded-md border border-red-200 bg-red-50 p-6 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
        {templates.error instanceof Error ? templates.error.message : "Unable to load prompt templates."}
      </section>
    );
  }

  const editable = Boolean(selected.organizationId);

  return (
    <section className="rounded-md border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="inline-flex items-center gap-2 rounded-full border border-violet-200 bg-violet-50 px-3 py-1 text-xs font-medium text-violet-800 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-200">
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
            Database-driven prompt templates
          </div>
          <h2 className="mt-3 text-base font-semibold">Prompt template library</h2>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-zinc-500 dark:text-zinc-400">
            Inbound, outbound, reminder, review, and sales behavior now comes from editable templates and
            reusable prompt blocks. Platform defaults are read-only; clone one to create your organization override.
          </p>
        </div>
        <Button type="button" variant="secondary" onClick={() => clone.mutate()} disabled={clone.isPending}>
          <Copy className="h-4 w-4" aria-hidden />
          {selected.organizationId ? "Duplicate" : "Customize"}
        </Button>
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-[280px_1fr]">
        <aside className="space-y-2">
          {categories.map((category) => {
            const items = templates.data?.filter((template) => template.category === category) ?? [];
            if (!items.length) return null;
            return (
              <div key={category} className="rounded-xl border border-zinc-200 p-2 dark:border-zinc-800">
                <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">{category}</p>
                {items.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    onClick={() => setSelectedId(template.id)}
                    className={`mt-1 w-full rounded-lg px-3 py-2 text-left text-sm transition ${
                      template.id === selected.id
                        ? "bg-teal-50 text-teal-900 dark:bg-teal-950/40 dark:text-teal-100"
                        : "hover:bg-zinc-50 dark:hover:bg-zinc-900"
                    }`}
                  >
                    <span className="block font-medium">{template.name}</span>
                    <span className="mt-0.5 block text-xs text-zinc-500">
                      {template.organizationId ? "Organization override" : "Platform default"} · v{template.version}
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
        </aside>

        <div className="space-y-4">
          <TemplateHeader template={selected} editable={editable} />
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            readOnly={!editable}
            className="min-h-72 w-full resize-y rounded-xl border border-zinc-200 bg-white px-4 py-3 font-mono text-xs leading-6 outline-none focus:border-teal-600 disabled:opacity-60 dark:border-zinc-800 dark:bg-zinc-950"
          />
          <VariableHelp
            variables={variables.data ?? []}
            used={preview.data?.variablesUsed ?? []}
            unknown={preview.data?.unknownVariables ?? []}
            missing={preview.data?.missingVariables ?? []}
          />

          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => update.mutate()} disabled={!editable || update.isPending}>
              <Save className="h-4 w-4" aria-hidden />
              Save template
            </Button>
            <Button type="button" variant="secondary" onClick={() => publish.mutate()} disabled={!editable || publish.isPending}>
              <Send className="h-4 w-4" aria-hidden />
              Publish active
            </Button>
            <Button type="button" variant="outline" onClick={() => preview.mutate()} disabled={preview.isPending}>
              <Eye className="h-4 w-4" aria-hidden />
              {preview.isPending ? "Rendering..." : "Preview / test"}
            </Button>
          </div>

          {preview.error ? (
            <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
              {preview.error instanceof Error ? preview.error.message : "Unable to preview prompt."}
            </div>
          ) : null}

          {preview.data ? <PromptPreviewPanel preview={preview.data} /> : null}

          <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
            <h3 className="text-sm font-semibold">Reusable prompt blocks</h3>
            <p className="mt-1 text-xs text-zinc-500">
              Blocks compose with the template at runtime. Default compliance, memory, tone, and output rules apply globally.
            </p>
            <div className="mt-4 space-y-3">
              {selected.blocks.map((block) => (
                <div key={block.id} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium">{block.name}</p>
                      <p className="text-xs text-zinc-500">{block.type} · order {block.sortOrder}</p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={!editable || block.isDefault || updateBlock.isPending}
                      onClick={() => updateBlock.mutate(block)}
                    >
                      Save block
                    </Button>
                  </div>
                  <textarea
                    value={blockDrafts[block.id] ?? block.content}
                    readOnly={!editable || block.isDefault}
                    onChange={(event) => setBlockDrafts((value) => ({ ...value, [block.id]: event.target.value }))}
                    className="mt-3 min-h-24 w-full resize-y rounded-md border border-zinc-200 bg-white px-3 py-2 text-xs leading-5 outline-none focus:border-teal-600 dark:border-zinc-800 dark:bg-zinc-950"
                  />
                </div>
              ))}
            </div>
          </div>

          {selected.versions.length ? (
            <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <History className="h-4 w-4" aria-hidden />
                Version history
              </h3>
              <div className="mt-3 flex flex-wrap gap-2">
                {selected.versions.map((version) => (
                  <Button
                    key={version.id}
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={!editable || rollback.isPending}
                    onClick={() => rollback.mutate(version.version)}
                  >
                    Roll back to v{version.version}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function TemplateHeader({ template, editable }: { template: PromptTemplateSummary; editable: boolean }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 text-sm dark:border-zinc-800 dark:bg-zinc-900/40">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div>
          <h3 className="font-semibold">{template.name}</h3>
          <p className="mt-1 text-zinc-500">{template.description ?? "No description"}</p>
        </div>
        <span className="rounded-full border border-zinc-200 bg-white px-3 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950">
          {editable ? "Editable override" : "Read-only default"}
        </span>
      </div>
      <div className="mt-3 flex flex-wrap gap-2 text-xs text-zinc-500">
        <span>{template.category}</span>
        <span>·</span>
        <span>{template.callDirection ?? "Any direction"}</span>
        <span>·</span>
        <span>{template.trigger ?? "Any trigger"}</span>
        <span>·</span>
        <span>{template.language}</span>
        <span>·</span>
        <span>{template.status}</span>
      </div>
    </div>
  );
}

function VariableHelp({
  variables,
  used,
  unknown,
  missing,
}: {
  variables: Array<{ key: string; label: string; description: string; example: string; required?: boolean }>;
  used: string[];
  unknown: string[];
  missing: string[];
}) {
  return (
    <div className="rounded-xl border border-dashed border-zinc-300 p-4 text-xs leading-5 text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
      <p className="font-semibold text-zinc-800 dark:text-zinc-100">Supported variables</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {variables.map((variable) => (
          <code
            key={variable.key}
            title={`${variable.description} Example: ${variable.example}`}
            className={`rounded-full border px-2 py-1 ${
              used.includes(variable.key)
                ? "border-teal-300 bg-teal-50 text-teal-800 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-200"
                : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950"
            }`}
          >
            {"{{"}
            {variable.key}
            {"}}"}
          </code>
        ))}
      </div>
      {unknown.length || missing.length ? (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          <p className="flex items-center gap-2 font-medium">
            <TriangleAlert className="h-4 w-4" aria-hidden />
            Prompt validation warnings
          </p>
          {unknown.length ? <p className="mt-1">Unknown variables: {unknown.join(", ")}</p> : null}
          {missing.length ? <p className="mt-1">Missing sample values: {missing.join(", ")}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function PromptPreviewPanel({ preview }: { preview: PromptPreviewResult }) {
  return (
    <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div>
          <h3 className="text-sm font-semibold">Rendered prompt preview</h3>
          <p className="mt-1 text-xs text-zinc-500">
            {preview.templateName} · v{preview.version} · ~{preview.tokenEstimate.toLocaleString()} tokens ·{" "}
            {preview.charCount.toLocaleString()} characters
          </p>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-medium ${
            preview.validation.ok
              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-200"
              : "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-200"
          }`}
        >
          {preview.validation.ok ? "Valid" : "Needs fixes"}
        </span>
      </div>
      {preview.validation.errors.length ? (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
          {preview.validation.errors.map((error) => (
            <p key={error}>{error}</p>
          ))}
        </div>
      ) : null}
      <pre className="mt-4 max-h-96 overflow-auto rounded-lg bg-zinc-950 p-4 text-xs leading-5 text-zinc-100">
        {preview.rendered}
      </pre>
    </div>
  );
}
