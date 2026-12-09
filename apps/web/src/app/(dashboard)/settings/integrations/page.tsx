"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, RotateCw, ShieldOff } from "lucide-react";
import { useState } from "react";
import { Button, cn } from "@ai-agent-platform/ui";
import { PageHeader } from "@/components/layout/page-header";
import {
  integrationClientsApi,
  type IntegrationClientSummary,
} from "@/lib/integration-clients-api";
import { useAuthStore } from "@/store/auth-store";

interface RevealedSecrets {
  clientName: string;
  key?: string;
  webhookSecret: string;
}

export default function IntegrationsSettingsPage() {
  const queryClient = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const canManage = user?.role === "OWNER" || user?.role === "ADMIN";
  const [name, setName] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [revealed, setRevealed] = useState<RevealedSecrets | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const clientsQuery = useQuery({
    queryKey: ["integration-clients"],
    queryFn: integrationClientsApi.list,
    enabled: canManage,
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["integration-clients"] });

  const create = useMutation({
    mutationFn: integrationClientsApi.create,
    onSuccess: (created) => {
      setRevealed({ clientName: created.name, key: created.key, webhookSecret: created.webhookSecret });
      setName("");
      setWebhookUrl("");
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: integrationClientsApi.revoke,
    onSuccess: () => {
      setNotice("Key revoked. It can no longer be used.");
      refresh();
    },
  });
  const rotate = useMutation({
    mutationFn: integrationClientsApi.rotateWebhookSecret,
    onSuccess: (result) => {
      setRevealed({ clientName: result.name, webhookSecret: result.webhookSecret });
      refresh();
    },
  });
  const saveUrl = useMutation({
    mutationFn: ({ id, url }: { id: string; url: string | null }) =>
      integrationClientsApi.update(id, { webhookUrl: url }),
    onSuccess: () => {
      setNotice("Webhook URL saved.");
      refresh();
    },
  });

  const error = create.error ?? revoke.error ?? rotate.error ?? saveUrl.error ?? clientsQuery.error;

  return (
    <div className="space-y-8">
      <PageHeader
        title="Integrations"
        description="API keys that let another system (for example the Sales CRM) place AI calls in this organization and receive the results."
      />

      {!canManage ? (
        <Banner tone="error" message="Only organization owners and admins can manage integration keys." />
      ) : null}
      {notice ? <Banner tone="success" message={notice} onDismiss={() => setNotice(null)} /> : null}
      {error ? <Banner tone="error" message={error instanceof Error ? error.message : "Something went wrong."} /> : null}

      {revealed ? (
        <section className="space-y-3 rounded-md border border-amber-300 bg-amber-50 p-5 text-sm dark:border-amber-900 dark:bg-amber-950/30">
          <h2 className="font-semibold">Copy these now for {revealed.clientName}</h2>
          <p className="text-zinc-600 dark:text-zinc-300">
            They are shown only once. Store them in the other system&apos;s protected configuration.
          </p>
          {revealed.key ? <SecretRow label="API key" value={revealed.key} /> : null}
          <SecretRow label="Webhook signing secret" value={revealed.webhookSecret} />
          <Button variant="outline" onClick={() => setRevealed(null)}>
            I have saved them
          </Button>
        </section>
      ) : null}

      <section className="rounded-md border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950">
        <div className="flex items-center gap-3">
          <KeyRound className="h-5 w-5 text-teal-700 dark:text-teal-300" aria-hidden="true" />
          <h2 className="text-base font-semibold">Create an API key</h2>
        </div>
        <form
          className="mt-5 grid gap-4 md:grid-cols-[1fr_1.4fr_auto] md:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate({ name, ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}) });
          }}
        >
          <label className="grid gap-1 text-sm font-medium">
            Name
            <input
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Zodo Sales CRM"
              maxLength={120}
              required
              disabled={!canManage}
            />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Webhook URL (optional, can be set later)
            <input
              className={inputClass}
              value={webhookUrl}
              onChange={(event) => setWebhookUrl(event.target.value)}
              placeholder="https://crm.example.com/api/v1/public/ai-rep/voice-events/<tenant>"
              disabled={!canManage}
            />
          </label>
          <Button type="submit" disabled={!canManage || create.isPending || !name.trim()}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Create key
          </Button>
        </form>
      </section>

      <section className="space-y-3">
        <h2 className="text-base font-semibold">Keys</h2>
        {clientsQuery.isLoading ? <p className="text-sm text-zinc-500">Loading keys...</p> : null}
        {clientsQuery.data && clientsQuery.data.length === 0 ? (
          <p className="rounded-md border border-dashed border-zinc-300 p-6 text-sm text-zinc-500 dark:border-zinc-700">
            No API keys yet. Create one above to connect the Sales CRM.
          </p>
        ) : null}
        {clientsQuery.data?.map((client) => (
          <ClientCard
            key={client.id}
            client={client}
            busy={revoke.isPending || rotate.isPending || saveUrl.isPending}
            onRevoke={() => {
              if (window.confirm(`Revoke "${client.name}"? Calls from this key stop immediately.`)) {
                revoke.mutate(client.id);
              }
            }}
            onRotate={() => {
              if (window.confirm("Issue a new webhook secret? The other system must be updated with it.")) {
                rotate.mutate(client.id);
              }
            }}
            onSaveUrl={(url) => saveUrl.mutate({ id: client.id, url })}
          />
        ))}
      </section>
    </div>
  );
}

function ClientCard({
  client,
  busy,
  onRevoke,
  onRotate,
  onSaveUrl,
}: {
  client: IntegrationClientSummary;
  busy: boolean;
  onRevoke: () => void;
  onRotate: () => void;
  onSaveUrl: (url: string | null) => void;
}) {
  const [url, setUrl] = useState(client.webhookUrl ?? "");
  return (
    <div className="rounded-md border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold">
            {client.name}{" "}
            <span
              className={cn(
                "ml-2 rounded px-2 py-0.5 text-xs",
                client.active
                  ? "bg-teal-50 text-teal-700 dark:bg-teal-950/40 dark:text-teal-300"
                  : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
              )}
            >
              {client.active ? "Active" : "Revoked"}
            </span>
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Key {client.keyPrefix}... | created {new Date(client.createdAt).toLocaleDateString()} | last used{" "}
            {client.lastUsedAt ? new Date(client.lastUsedAt).toLocaleString() : "never"}
          </p>
        </div>
        {client.active ? (
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} onClick={onRotate}>
              <RotateCw className="h-4 w-4" aria-hidden="true" />
              New webhook secret
            </Button>
            <Button variant="outline" disabled={busy} onClick={onRevoke}>
              <ShieldOff className="h-4 w-4" aria-hidden="true" />
              Revoke
            </Button>
          </div>
        ) : null}
      </div>
      {client.active ? (
        <form
          className="mt-4 flex flex-col gap-2 sm:flex-row"
          onSubmit={(event) => {
            event.preventDefault();
            onSaveUrl(url.trim() ? url.trim() : null);
          }}
        >
          <input
            className={cn(inputClass, "flex-1")}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="Webhook URL (https://...)"
            aria-label={`Webhook URL for ${client.name}`}
          />
          <Button type="submit" variant="outline" disabled={busy}>
            Save webhook URL
          </Button>
        </form>
      ) : null}
    </div>
  );
}

function SecretRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid gap-1">
      <span className="text-xs font-medium uppercase tracking-wide text-zinc-500">{label}</span>
      <div className="flex gap-2">
        <code className="flex-1 break-all rounded bg-white px-3 py-2 text-xs dark:bg-zinc-900">{value}</code>
        <Button
          variant="outline"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => setCopied(true));
          }}
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

function Banner({
  tone,
  message,
  onDismiss,
}: {
  tone: "error" | "success";
  message: string;
  onDismiss?: () => void;
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-4 rounded-md border px-4 py-3 text-sm",
        tone === "error"
          ? "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
          : "border-teal-200 bg-teal-50 text-teal-700 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-300",
      )}
    >
      <span>{message}</span>
      {onDismiss ? (
        <button className="text-xs font-medium" onClick={onDismiss}>
          Dismiss
        </button>
      ) : null}
    </div>
  );
}

const inputClass =
  "h-10 rounded-md border border-zinc-300 bg-white px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900";
