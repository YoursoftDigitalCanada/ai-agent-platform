"use client";

import { Button } from "@ai-agent-platform/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { RealtimePromptPreview } from "@/components/prompts/realtime-prompt-preview";
import { authApi } from "@/lib/auth-api";

export default function CampaignDetailsPage() {
  const { id } = useParams<{ id: string }>();
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["campaign", id], queryFn: () => authApi.campaign(id) });
  const [form, setForm] = useState({
    name: "",
    description: "",
    promptInstructions: "",
    offer: "",
    callObjective: "",
    targetAudience: "",
    qualificationQuestions: "",
    objectionHandling: "",
    callToAction: "",
  });
  const action = useMutation({
    mutationFn: (operation: "start" | "pause" | "resume" | "cancel") => ({ start: authApi.startCampaign, pause: authApi.pauseCampaign, resume: authApi.resumeCampaign, cancel: authApi.cancelCampaign })[operation](id),
    onSuccess: async () => {
      await Promise.all([client.invalidateQueries({ queryKey: ["campaign", id] }), client.invalidateQueries({ queryKey: ["campaigns"] })]);
    },
  });
  const update = useMutation({
    mutationFn: () => authApi.updateCampaign(id, {
      name: form.name,
      description: form.description,
      promptInstructions: form.promptInstructions,
      offer: form.offer,
      callObjective: form.callObjective,
      targetAudience: form.targetAudience,
      qualificationQuestions: lines(form.qualificationQuestions),
      objectionHandling: objectionMap(form.objectionHandling),
      callToAction: form.callToAction,
    }),
    onSuccess: async () => {
      await Promise.all([client.invalidateQueries({ queryKey: ["campaign", id] }), client.invalidateQueries({ queryKey: ["campaigns"] })]);
    },
  });
  const preview = useMutation({
    mutationFn: () => authApi.previewRealtimePrompt({
      agentId: campaign!.assignedAgent.id,
      campaignId: campaign!.id,
      callDirection: "OUTBOUND",
      outboundReasonType: "SYSTEM_TRIGGER",
      campaignType: campaign!.campaignType,
    }),
  });
  const campaign = query.data;
  useEffect(() => {
    if (!campaign) return;
    setForm({
      name: campaign.name,
      description: campaign.description ?? "",
      promptInstructions: campaign.promptInstructions ?? "",
      offer: campaign.offer ?? "",
      callObjective: campaign.callObjective ?? "",
      targetAudience: campaign.targetAudience ?? "",
      qualificationQuestions: campaign.qualificationQuestions.join("\n"),
      objectionHandling: Object.entries(campaign.objectionHandling ?? {}).map(([key, value]) => `${key}: ${String(value)}`).join("\n"),
      callToAction: campaign.callToAction ?? "",
    });
  }, [campaign]);
  if (!campaign) return <p className="p-8 text-sm text-zinc-500">Loading campaign…</p>;
  return (
    <div className="space-y-6">
      <PageHeader title={campaign.name} description={`${format(campaign.campaignType)} · ${campaign.assignedAgent.name}`} action={
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => preview.mutate()} disabled={preview.isPending}>
            {preview.isPending ? "Previewing…" : "Preview Realtime Prompt"}
          </Button>
          {["DRAFT", "SCHEDULED"].includes(campaign.status) ? <Button onClick={() => action.mutate("start")}>Start</Button> : null}
          {campaign.status === "RUNNING" ? <Button variant="outline" onClick={() => action.mutate("pause")}>Pause</Button> : null}
          {campaign.status === "PAUSED" ? <Button onClick={() => action.mutate("resume")}>Resume</Button> : null}
          {!(["COMPLETED", "CANCELLED"].includes(campaign.status)) ? <Button variant="ghost" onClick={() => action.mutate("cancel")}>Cancel</Button> : null}
        </div>
      } />
      <section className="grid gap-4 md:grid-cols-5">
        {Object.entries({ Targets: campaign.metrics.targets, "Calls completed": campaign.metrics.callsCompleted, "Connection rate": `${campaign.metrics.connectionRate.toFixed(1)}%`, "Qualification rate": `${campaign.metrics.qualificationRate.toFixed(1)}%`, "Appointment rate": `${campaign.metrics.appointmentRate.toFixed(1)}%` }).map(([label, value]) => (
          <div key={label} className="rounded-xl border bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950"><p className="text-xs text-zinc-500">{label}</p><p className="mt-2 text-2xl font-semibold">{value}</p></div>
        ))}
      </section>
      {preview.data ? <RealtimePromptPreview preview={preview.data} /> : null}
      {preview.error ? <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">{preview.error.message}</p> : null}
      <section className="rounded-xl border bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
        <div className="mb-4">
          <h2 className="font-semibold">Campaign prompt layer</h2>
          <p className="mt-1 text-sm text-zinc-500">These fields are injected after the workflow prompt and before lead/customer context.</p>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Campaign name"><input className={inputClass} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
          <Field label="Description"><input className={inputClass} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></Field>
          <Field label="Campaign Prompt Instructions"><textarea className={textareaClass} rows={4} value={form.promptInstructions} onChange={(event) => setForm({ ...form, promptInstructions: event.target.value })} /></Field>
          <Field label="Offer"><textarea className={textareaClass} rows={4} value={form.offer} onChange={(event) => setForm({ ...form, offer: event.target.value })} /></Field>
          <Field label="Call Objective"><textarea className={textareaClass} rows={3} value={form.callObjective} onChange={(event) => setForm({ ...form, callObjective: event.target.value })} /></Field>
          <Field label="Target Audience"><textarea className={textareaClass} rows={3} value={form.targetAudience} onChange={(event) => setForm({ ...form, targetAudience: event.target.value })} /></Field>
          <Field label="Qualification Questions"><textarea className={textareaClass} rows={4} value={form.qualificationQuestions} placeholder="One question per line" onChange={(event) => setForm({ ...form, qualificationQuestions: event.target.value })} /></Field>
          <Field label="Objection Handling"><textarea className={textareaClass} rows={4} value={form.objectionHandling} placeholder="Too busy: Offer a 15-minute demo" onChange={(event) => setForm({ ...form, objectionHandling: event.target.value })} /></Field>
          <Field label="Call To Action"><textarea className={textareaClass} rows={3} value={form.callToAction} onChange={(event) => setForm({ ...form, callToAction: event.target.value })} /></Field>
        </div>
        <div className="mt-4 flex items-center gap-3">
          <Button onClick={() => update.mutate()} disabled={update.isPending || ["COMPLETED", "CANCELLED"].includes(campaign.status)}>
            {update.isPending ? "Saving…" : "Save campaign prompt"}
          </Button>
          {update.error ? <span className="text-sm text-red-600">{update.error.message}</span> : null}
        </div>
      </section>
      <section className="overflow-hidden rounded-xl border bg-white dark:border-zinc-800 dark:bg-zinc-950">
        <div className="grid grid-cols-[1.4fr_130px_100px_150px_140px] border-b px-4 py-3 text-xs uppercase text-zinc-500 dark:border-zinc-800"><span>Customer</span><span>Target status</span><span>Attempts</span><span>Call outcome</span><span>Conversion</span></div>
        {(campaign.targets ?? []).map((target) => (
          <div key={target.id} className="grid grid-cols-[1.4fr_130px_100px_150px_140px] border-b px-4 py-4 text-sm last:border-0 dark:border-zinc-900">
            <div><p className="font-medium">{target.customerProfile.name}</p><p className="text-xs text-zinc-500">{target.customerProfile.phone}</p></div>
            <span>{format(target.status)}</span><span>{target.attemptCount}</span><span>{target.outboundCall ? format(target.outboundCall.status) : "—"}</span><span>{target.outboundCall?.appointmentBooked ? "Appointment" : target.outboundCall?.qualified ? "Qualified" : "—"}</span>
          </div>
        ))}
      </section>
    </div>
  );
}
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="space-y-1 text-sm"><span className="font-medium">{label}</span>{children}</label>;
}
function format(value: string) { return value.toLowerCase().replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase()); }
const inputClass = "w-full rounded-md border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-950";
const textareaClass = "w-full rounded-md border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-950";
function lines(value: string) { return value.split("\n").map((item) => item.trim()).filter(Boolean); }
function objectionMap(value: string) {
  return Object.fromEntries(lines(value).map((line) => {
    const [key, ...rest] = line.split(":");
    return [key.trim(), rest.join(":").trim()];
  }).filter(([key, response]) => key && response));
}
