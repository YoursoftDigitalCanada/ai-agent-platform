"use client";

import type {
  CallDirection,
  CreatePromptBlockInput,
  CreatePromptTemplateInput,
  PromptBlockSummary,
  PromptBlockType,
  PromptPreviewResult,
  PromptTemplateCategory,
  PromptTemplateSummary,
  PromptTemplateStatus,
  UpdatePromptBlockInput,
} from "@ai-agent-platform/types";
import { Button } from "@ai-agent-platform/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Copy,
  Eye,
  History,
  Plus,
  Save,
  Send,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { RealtimePromptPreview } from "@/components/prompts/realtime-prompt-preview";
import { authApi } from "@/lib/auth-api";

const categories: PromptTemplateCategory[] = [
  "RECEPTIONIST",
  "SUPPORT",
  "BOOKING",
  "SALES",
  "REMINDER",
  "REVIEW",
  "CALLBACK",
  "REENGAGEMENT",
  "SATISFACTION",
  "GENERAL",
];
const directions: Array<"" | CallDirection> = ["", "INBOUND", "OUTBOUND"];
const languages = ["en", "fr", "hi"] as const;
const statuses: PromptTemplateStatus[] = ["DRAFT", "ACTIVE", "ARCHIVED"];
const blockTypes: PromptBlockType[] = [
  "GREETING",
  "BUSINESS",
  "SALES_RULES",
  "BOOKING_RULES",
  "MEMORY_RULES",
  "COMPLIANCE",
  "TONE",
  "OUTPUT_RULES",
  "CUSTOM",
];

const defaultCreateForm: CreatePromptTemplateInput = {
  name: "",
  description: "",
  category: "SALES",
  callDirection: "OUTBOUND",
  trigger: "",
  industry: "",
  language: "en",
  systemPrompt:
    "You are {{agent_name}}, an AI employee for {{company_name}}. Agent-specific business instructions are the source of truth: {{agent_system_prompt}}. Help the customer naturally, ask one question at a time, and use tools only after collecting required information.",
};

const defaultBlockForm: CreatePromptBlockInput = {
  type: "CUSTOM",
  name: "",
  content: "",
  sortOrder: 500,
  enabled: true,
};

export function PromptTemplateManager() {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [metaDraft, setMetaDraft] = useState<TemplateMetaDraft | null>(null);
  const [blockDrafts, setBlockDrafts] = useState<Record<string, BlockDraft>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<CreatePromptTemplateInput>(defaultCreateForm);
  const [blockForm, setBlockForm] = useState<CreatePromptBlockInput>(defaultBlockForm);

  const templates = useQuery({
    queryKey: ["prompt-templates"],
    queryFn: () => authApi.promptTemplates(),
  });
  const variables = useQuery({
    queryKey: ["prompt-variables"],
    queryFn: () => authApi.promptVariables(),
  });
  const agents = useQuery({
    queryKey: ["agents", "prompt-preview"],
    queryFn: () => authApi.agents({ status: "ACTIVE", limit: 1 }),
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
    setMetaDraft(toMetaDraft(selected));
    setBlockDrafts(Object.fromEntries(selected.blocks.map((block) => [block.id, toBlockDraft(block)])));
    setBlockForm(defaultBlockForm);
  }, [selected]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["prompt-templates"] });

  const createTemplate = useMutation({
    mutationFn: () =>
      authApi.createPromptTemplate({
        ...createForm,
        name: createForm.name.trim(),
        description: createForm.description?.trim() || undefined,
        industry: createForm.industry?.trim() || undefined,
        trigger: createForm.trigger?.trim() || undefined,
        callDirection: createForm.callDirection || undefined,
        systemPrompt: createForm.systemPrompt.trim(),
      }),
    onSuccess: async (template) => {
      setSelectedId(template.id);
      setCreateOpen(false);
      setCreateForm(defaultCreateForm);
      await invalidate();
    },
  });

  const update = useMutation({
    mutationFn: () => {
      if (!selected || !metaDraft) throw new Error("Select an editable template first.");
      return authApi.updatePromptTemplate(selected.id, {
        name: metaDraft.name,
        description: metaDraft.description,
        category: metaDraft.category,
        callDirection: metaDraft.callDirection || null,
        language: metaDraft.language,
        industry: metaDraft.industry,
        trigger: metaDraft.trigger,
        status: metaDraft.status,
        systemPrompt: draft,
      });
    },
    onSuccess: async (template) => {
      setSelectedId(template.id);
      await invalidate();
    },
  });

  const publish = useMutation({
    mutationFn: () => authApi.publishPromptTemplate(selected!.id),
    onSuccess: async (template) => {
      setSelectedId(template.id);
      await invalidate();
    },
  });

  const clone = useMutation({
    mutationFn: () => authApi.clonePromptTemplate(selected!.id),
    onSuccess: async (template) => {
      setSelectedId(template.id);
      await invalidate();
    },
  });

  const archive = useMutation({
    mutationFn: () => authApi.deletePromptTemplate(selected!.id),
    onSuccess: async () => {
      setSelectedId("");
      await invalidate();
    },
  });

  const rollback = useMutation({
    mutationFn: (version: number) => authApi.rollbackPromptTemplate(selected!.id, version),
    onSuccess: async (template) => {
      setSelectedId(template.id);
      await invalidate();
    },
  });

  const createBlock = useMutation({
    mutationFn: () =>
      authApi.createPromptBlock(selected!.id, {
        ...blockForm,
        name: blockForm.name.trim(),
        content: blockForm.content.trim(),
        sortOrder: Number(blockForm.sortOrder ?? 500),
      }),
    onSuccess: async (template) => {
      setSelectedId(template.id);
      setBlockForm(defaultBlockForm);
      await invalidate();
    },
  });

  const updateBlock = useMutation({
    mutationFn: (block: PromptBlockSummary) => {
      const draftBlock = blockDrafts[block.id] ?? toBlockDraft(block);
      const input: UpdatePromptBlockInput = {
        type: draftBlock.type,
        name: draftBlock.name,
        content: draftBlock.content,
        sortOrder: Number(draftBlock.sortOrder),
        enabled: draftBlock.enabled,
      };
      return authApi.updatePromptBlock(selected!.id, block.id, input);
    },
    onSuccess: async (template) => {
      setSelectedId(template.id);
      await invalidate();
    },
  });

  const deleteBlock = useMutation({
    mutationFn: (blockId: string) => authApi.deletePromptBlock(selected!.id, blockId),
    onSuccess: async (template) => {
      setSelectedId(template.id);
      await invalidate();
    },
  });

  const preview = useMutation({
    mutationFn: () => authApi.previewPromptTemplate(selected!.id, { systemPrompt: draft }),
  });
  const realtimePreview = useMutation({
    mutationFn: () => {
      const agent = agents.data?.data[0];
      if (!agent) throw new Error("Create an active agent before previewing realtime prompts.");
      return authApi.previewRealtimePrompt({
        agentId: agent.id,
        callDirection: selected?.callDirection || "INBOUND",
      });
    },
  });

  if (templates.isLoading) {
    return (
      <section className="rounded-md border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950">
        <p className="text-sm text-zinc-500">Loading prompt templates…</p>
      </section>
    );
  }

  if (templates.error || !selected || !metaDraft) {
    return (
      <section className="rounded-md border border-red-200 bg-red-50 p-6 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
        {templates.error instanceof Error ? templates.error.message : "Unable to load prompt templates."}
      </section>
    );
  }

  const editable = Boolean(selected.organizationId);
  const canCreate = createForm.name.trim().length >= 2 && createForm.systemPrompt.trim().length >= 20;
  const canCreateBlock = editable && blockForm.name.trim().length >= 2 && blockForm.content.trim().length >= 5;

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
            Create, clone, edit, publish, archive, and compose prompt blocks for each tenant. Platform defaults remain protected; clone them when you want an organization-specific version.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => setCreateOpen((value) => !value)}>
            <Plus className="h-4 w-4" aria-hidden />
            New template
          </Button>
          <Button type="button" variant="secondary" onClick={() => clone.mutate()} disabled={clone.isPending}>
            <Copy className="h-4 w-4" aria-hidden />
            {editable ? "Duplicate" : "Customize"}
          </Button>
        </div>
      </div>

      {createOpen ? (
        <div className="mt-5 rounded-xl border border-teal-200 bg-teal-50/40 p-4 dark:border-teal-900/60 dark:bg-teal-950/20">
          <h3 className="text-sm font-semibold">Create prompt template</h3>
          <TemplateFields value={createForm} onChange={setCreateForm} />
          <textarea
            value={createForm.systemPrompt}
            onChange={(event) => setCreateForm((value) => ({ ...value, systemPrompt: event.target.value }))}
            className="mt-3 min-h-40 w-full resize-y rounded-xl border border-zinc-200 bg-white px-4 py-3 font-mono text-xs leading-6 outline-none focus:border-teal-600 dark:border-zinc-800 dark:bg-zinc-950"
          />
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" onClick={() => createTemplate.mutate()} disabled={!canCreate || createTemplate.isPending}>
              Create template
            </Button>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
          </div>
          {createTemplate.error ? <ErrorLine error={createTemplate.error} /> : null}
        </div>
      ) : null}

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
                      {template.organizationId ? "Organization override" : "Platform default"} · {template.status} · v{template.version}
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
        </aside>

        <div className="space-y-4">
          <TemplateHeader template={selected} editable={editable} />
          <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
            <h3 className="text-sm font-semibold">Template settings</h3>
            <TemplateMetaFields value={metaDraft} onChange={setMetaDraft} disabled={!editable} />
          </div>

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
              Save changes
            </Button>
            <Button type="button" variant="secondary" onClick={() => publish.mutate()} disabled={!editable || publish.isPending}>
              <Send className="h-4 w-4" aria-hidden />
              Publish active
            </Button>
            <Button type="button" variant="outline" onClick={() => preview.mutate()} disabled={preview.isPending}>
              <Eye className="h-4 w-4" aria-hidden />
              {preview.isPending ? "Rendering..." : "Preview / test"}
            </Button>
            <Button type="button" variant="outline" onClick={() => realtimePreview.mutate()} disabled={realtimePreview.isPending}>
              <Eye className="h-4 w-4" aria-hidden />
              {realtimePreview.isPending ? "Rendering..." : "Preview realtime"}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="border-red-200 text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/30"
              onClick={() => {
                if (confirm(`Archive "${selected.name}"? It will stop showing in the template library.`)) archive.mutate();
              }}
              disabled={!editable || archive.isPending}
            >
              <Archive className="h-4 w-4" aria-hidden />
              Archive
            </Button>
          </div>
          {update.error ? <ErrorLine error={update.error} /> : null}
          {publish.error ? <ErrorLine error={publish.error} /> : null}
          {archive.error ? <ErrorLine error={archive.error} /> : null}
          {preview.error ? <ErrorLine error={preview.error} /> : null}
          {realtimePreview.error ? <ErrorLine error={realtimePreview.error} /> : null}

          {preview.data ? <PromptPreviewPanel preview={preview.data} /> : null}
          {realtimePreview.data ? <RealtimePromptPreview preview={realtimePreview.data} /> : null}

          <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
            <h3 className="text-sm font-semibold">Reusable prompt blocks</h3>
            <p className="mt-1 text-xs text-zinc-500">
              Blocks compose with the template at runtime. Add business rules, outbound sales rules, booking rules, tone rules, or custom campaign instructions here.
            </p>

            <div className="mt-4 rounded-lg border border-dashed border-zinc-300 p-3 dark:border-zinc-700">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Add block</h4>
              <BlockFields value={blockForm} onChange={setBlockForm} disabled={!editable} />
              <textarea
                value={blockForm.content}
                readOnly={!editable}
                onChange={(event) => setBlockForm((value) => ({ ...value, content: event.target.value }))}
                placeholder="Example: For outbound marketing calls, confirm the right person, ask if now is a good time, explain the campaign reason briefly, and offer a demo."
                className="mt-3 min-h-24 w-full resize-y rounded-md border border-zinc-200 bg-white px-3 py-2 text-xs leading-5 outline-none focus:border-teal-600 dark:border-zinc-800 dark:bg-zinc-950"
              />
              <div className="mt-3">
                <Button type="button" size="sm" onClick={() => createBlock.mutate()} disabled={!canCreateBlock || createBlock.isPending}>
                  <Plus className="h-4 w-4" aria-hidden />
                  Add block
                </Button>
              </div>
              {createBlock.error ? <ErrorLine error={createBlock.error} /> : null}
            </div>

            <div className="mt-4 space-y-3">
              {selected.blocks.length ? selected.blocks.map((block) => {
                const blockDraft = blockDrafts[block.id] ?? toBlockDraft(block);
                return (
                  <div key={block.id} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                      <div className="flex-1">
                        <BlockFields
                          value={blockDraft}
                          disabled={!editable || block.isDefault}
                          onChange={(value) => setBlockDrafts((current) => ({ ...current, [block.id]: value }))}
                        />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={!editable || block.isDefault || updateBlock.isPending}
                          onClick={() => updateBlock.mutate(block)}
                        >
                          Save block
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="border-red-200 text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/30"
                          disabled={!editable || block.isDefault || deleteBlock.isPending}
                          onClick={() => {
                            if (confirm(`Delete block "${block.name}"?`)) deleteBlock.mutate(block.id);
                          }}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden />
                          Delete
                        </Button>
                      </div>
                    </div>
                    <textarea
                      value={blockDraft.content}
                      readOnly={!editable || block.isDefault}
                      onChange={(event) =>
                        setBlockDrafts((value) => ({
                          ...value,
                          [block.id]: { ...(value[block.id] ?? blockDraft), content: event.target.value },
                        }))
                      }
                      className="mt-3 min-h-24 w-full resize-y rounded-md border border-zinc-200 bg-white px-3 py-2 text-xs leading-5 outline-none focus:border-teal-600 dark:border-zinc-800 dark:bg-zinc-950"
                    />
                  </div>
                );
              }) : (
                <p className="rounded-lg border border-dashed border-zinc-300 p-4 text-sm text-zinc-500 dark:border-zinc-700">
                  No template-specific blocks yet. Add one above or rely on the global platform blocks.
                </p>
              )}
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

type TemplateMetaDraft = {
  name: string;
  description: string;
  category: PromptTemplateCategory;
  callDirection: "" | CallDirection;
  language: "en" | "fr" | "hi";
  industry: string;
  trigger: string;
  status: PromptTemplateStatus;
};

type BlockDraft = {
  type: PromptBlockType;
  name: string;
  content: string;
  sortOrder: number;
  enabled: boolean;
};

function toMetaDraft(template: PromptTemplateSummary): TemplateMetaDraft {
  return {
    name: template.name,
    description: template.description ?? "",
    category: template.category,
    callDirection: template.callDirection ?? "",
    language: template.language,
    industry: template.industry ?? "",
    trigger: template.trigger ?? "",
    status: template.status,
  };
}

function toBlockDraft(block: PromptBlockSummary): BlockDraft {
  return {
    type: block.type as PromptBlockType,
    name: block.name,
    content: block.content,
    sortOrder: block.sortOrder,
    enabled: block.enabled,
  };
}

function TemplateFields({
  value,
  onChange,
}: {
  value: CreatePromptTemplateInput;
  onChange: (value: CreatePromptTemplateInput) => void;
}) {
  return (
    <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
      <input className="field" placeholder="Template name" value={value.name} onChange={(event) => onChange({ ...value, name: event.target.value })} />
      <select className="field" value={value.category} onChange={(event) => onChange({ ...value, category: event.target.value as PromptTemplateCategory })}>
        {categories.map((category) => <option key={category} value={category}>{label(category)}</option>)}
      </select>
      <select className="field" value={value.callDirection ?? ""} onChange={(event) => onChange({ ...value, callDirection: event.target.value ? event.target.value as CallDirection : null })}>
        {directions.map((direction) => <option key={direction || "any"} value={direction}>{direction ? label(direction) : "Any direction"}</option>)}
      </select>
      <select className="field" value={value.language ?? "en"} onChange={(event) => onChange({ ...value, language: event.target.value as "en" | "fr" | "hi" })}>
        {languages.map((language) => <option key={language} value={language}>{language}</option>)}
      </select>
      <input className="field" placeholder="Industry, e.g. Roofing" value={value.industry ?? ""} onChange={(event) => onChange({ ...value, industry: event.target.value })} />
      <input className="field" placeholder="Trigger, e.g. LEAD_FOLLOW_UP" value={value.trigger ?? ""} onChange={(event) => onChange({ ...value, trigger: event.target.value })} />
      <input className="field md:col-span-2" placeholder="Description" value={value.description ?? ""} onChange={(event) => onChange({ ...value, description: event.target.value })} />
    </div>
  );
}

function TemplateMetaFields({
  value,
  onChange,
  disabled,
}: {
  value: TemplateMetaDraft;
  onChange: (value: TemplateMetaDraft) => void;
  disabled?: boolean;
}) {
  return (
    <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
      <input className="field" disabled={disabled} placeholder="Template name" value={value.name} onChange={(event) => onChange({ ...value, name: event.target.value })} />
      <select className="field" disabled={disabled} value={value.category} onChange={(event) => onChange({ ...value, category: event.target.value as PromptTemplateCategory })}>
        {categories.map((category) => <option key={category} value={category}>{label(category)}</option>)}
      </select>
      <select className="field" disabled={disabled} value={value.callDirection} onChange={(event) => onChange({ ...value, callDirection: event.target.value as "" | CallDirection })}>
        {directions.map((direction) => <option key={direction || "any"} value={direction}>{direction ? label(direction) : "Any direction"}</option>)}
      </select>
      <select className="field" disabled={disabled} value={value.language} onChange={(event) => onChange({ ...value, language: event.target.value as "en" | "fr" | "hi" })}>
        {languages.map((language) => <option key={language} value={language}>{language}</option>)}
      </select>
      <input className="field" disabled={disabled} placeholder="Industry" value={value.industry} onChange={(event) => onChange({ ...value, industry: event.target.value })} />
      <input className="field" disabled={disabled} placeholder="Trigger" value={value.trigger} onChange={(event) => onChange({ ...value, trigger: event.target.value })} />
      <select className="field" disabled={disabled} value={value.status} onChange={(event) => onChange({ ...value, status: event.target.value as PromptTemplateStatus })}>
        {statuses.map((status) => <option key={status} value={status}>{label(status)}</option>)}
      </select>
      <input className="field" disabled={disabled} placeholder="Description" value={value.description} onChange={(event) => onChange({ ...value, description: event.target.value })} />
    </div>
  );
}

function BlockFields<T extends BlockDraft | CreatePromptBlockInput>({
  value,
  onChange,
  disabled,
}: {
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="mt-3 grid gap-3 md:grid-cols-4">
      <input className="field" disabled={disabled} placeholder="Block name" value={value.name} onChange={(event) => onChange({ ...value, name: event.target.value })} />
      <select className="field" disabled={disabled} value={value.type} onChange={(event) => onChange({ ...value, type: event.target.value as PromptBlockType })}>
        {blockTypes.map((type) => <option key={type} value={type}>{label(type)}</option>)}
      </select>
      <input className="field" disabled={disabled} type="number" min={0} placeholder="Sort order" value={value.sortOrder ?? 500} onChange={(event) => onChange({ ...value, sortOrder: Number(event.target.value) })} />
      <label className="flex h-10 items-center gap-2 rounded-md border border-zinc-200 px-3 text-sm dark:border-zinc-800">
        <input type="checkbox" disabled={disabled} checked={Boolean(value.enabled)} onChange={(event) => onChange({ ...value, enabled: event.target.checked })} />
        Enabled
      </label>
    </div>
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
          {editable ? "Editable override" : "Read-only platform default"}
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
      {!editable ? (
        <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          Platform defaults are protected. Click <strong>Customize</strong> to clone this template for your organization, then you can edit it.
        </p>
      ) : null}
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

function ErrorLine({ error }: { error: unknown }) {
  return (
    <p className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
      {error instanceof Error ? error.message : "Action failed."}
    </p>
  );
}

function label(value: string) {
  return value.toLowerCase().replaceAll("_", " ").replace(/^./, (character) => character.toUpperCase());
}
