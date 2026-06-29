"use client";

import type { Campaign, CampaignScheduleType, CampaignType, CustomerProfile } from "@ai-agent-platform/types";
import { Button, cn } from "@ai-agent-platform/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, FileUp, PhoneCall, Play, ShieldCheck, UsersRound } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { SkeletonBlock } from "@/components/layout/page-loader";
import { authApi } from "@/lib/auth-api";

const campaignTypes: CampaignType[] = ["FOLLOW_UP", "RE_ENGAGEMENT", "REMINDER", "SALES_OUTREACH"];

export default function BulkCallingPage() {
  const queryClient = useQueryClient();
  const [name, setName] = useState("Bulk AI Calling Run");
  const [campaignType, setCampaignType] = useState<CampaignType>("FOLLOW_UP");
  const [agentId, setAgentId] = useState("");
  const [scheduleType, setScheduleType] = useState<CampaignScheduleType>("IMMEDIATE");
  const [scheduledAt, setScheduledAt] = useState("");
  const [maxAttempts, setMaxAttempts] = useState(1);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [createdCampaign, setCreatedCampaign] = useState<Campaign | null>(null);

  const customers = useQuery({
    queryKey: ["customers", "bulk-calling"],
    queryFn: () => authApi.customers(),
    staleTime: 30_000,
  });
  const agents = useQuery({
    queryKey: ["agents", "bulk-calling"],
    queryFn: () => authApi.agents({ status: "ACTIVE", limit: 100 }),
    staleTime: 30_000,
  });
  const campaigns = useQuery({
    queryKey: ["campaigns", "bulk-calling"],
    queryFn: () => authApi.campaigns({ limit: 10 }),
    staleTime: 15_000,
  });

  const callableCustomers = useMemo(
    () => (customers.data ?? []).filter((customer) => Boolean(customer.phone)),
    [customers.data],
  );
  const estimate = useMemo(() => {
    const calls = selected.length * maxAttempts;
    const minutes = calls * 3;
    return { calls, minutes };
  }, [maxAttempts, selected.length]);

  const createAndStart = useMutation({
    mutationFn: async () => {
      const campaign = await authApi.createCampaign({
        name: name.trim(),
        campaignType,
        assignedAgentId: agentId,
        scheduleType,
        scheduledAt: scheduleType === "SCHEDULED" && scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        maxAttempts,
        customerProfileIds: selected,
      });
      return authApi.startCampaign(campaign.id);
    },
    onSuccess: async (campaign) => {
      setCreatedCampaign(campaign);
      setSelected([]);
      setConfirmed(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["campaigns"] }),
        queryClient.invalidateQueries({ queryKey: ["outbound-calls"] }),
      ]);
    },
  });

  const ready =
    Boolean(name.trim()) &&
    Boolean(agentId) &&
    selected.length > 0 &&
    confirmed &&
    (scheduleType !== "SCHEDULED" || Boolean(scheduledAt));

  function toggleCustomer(id: string, checked: boolean) {
    setSelected((current) => checked ? Array.from(new Set([...current, id])) : current.filter((item) => item !== id));
    setConfirmed(false);
  }

  function selectAllCallable() {
    setSelected(callableCustomers.map((customer) => customer.id));
    setConfirmed(false);
  }

  function clearSelection() {
    setSelected([]);
    setConfirmed(false);
  }

  return (
    <div className="space-y-7">
      <PageHeader
        title="Bulk Calling"
        description="Create serialized outbound AI calling runs from your CRM. Calls are queued safely through campaigns — no predictive dialer, no parallel spam dialing."
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" asChild>
              <Link href="/leads/imports">
                <FileUp className="h-4 w-4" />
                Import leads
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href="/campaigns">View campaigns</Link>
            </Button>
          </div>
        }
      />

      <section className="grid gap-4 md:grid-cols-3">
        <SafetyCard icon={ShieldCheck} title="Safe by design" copy="Runs through the existing campaign engine and dispatches one active campaign call per organization." />
        <SafetyCard icon={UsersRound} title="Tenant isolated" copy="Only callable customer profiles in your organization can be selected or targeted." />
        <SafetyCard icon={CalendarClock} title="Controlled launch" copy="Choose immediate or scheduled launch, max attempts, and pause/cancel from campaign details." />
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="Run name">
            <input className={inputClass} value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label="Campaign type">
            <select className={inputClass} value={campaignType} onChange={(event) => setCampaignType(event.target.value as CampaignType)}>
              {campaignTypes.map((type) => <option key={type} value={type}>{format(type)}</option>)}
            </select>
          </Field>
          <Field label="AI agent">
            <select className={inputClass} value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              <option value="">Select active agent</option>
              {(agents.data?.data ?? []).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </Field>
          <Field label="Launch">
            <select className={inputClass} value={scheduleType} onChange={(event) => setScheduleType(event.target.value as CampaignScheduleType)}>
              <option value="IMMEDIATE">Start immediately</option>
              <option value="SCHEDULED">Schedule for later</option>
            </select>
          </Field>
          {scheduleType === "SCHEDULED" ? (
            <Field label="Scheduled time">
              <input className={inputClass} type="datetime-local" value={scheduledAt} onChange={(event) => setScheduledAt(event.target.value)} />
            </Field>
          ) : null}
          <Field label="Max attempts">
            <select className={inputClass} value={maxAttempts} onChange={(event) => setMaxAttempts(Number(event.target.value))}>
              {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value} attempt{value === 1 ? "" : "s"}</option>)}
            </select>
          </Field>
        </div>
      </section>

      <section className="grid gap-6 xl:grid-cols-[1fr_360px]">
        <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 p-4 dark:border-zinc-800">
            <div>
              <h2 className="font-semibold">Callable customers</h2>
              <p className="text-sm text-zinc-500">{selected.length} selected from {callableCustomers.length} callable profiles</p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={selectAllCallable} disabled={!callableCustomers.length}>Select all visible</Button>
              <Button variant="ghost" size="sm" onClick={clearSelection} disabled={!selected.length}>Clear</Button>
            </div>
          </div>
          {customers.isLoading ? (
            <div className="p-5"><SkeletonBlock className="h-56" /></div>
          ) : (
            <div className="max-h-[540px] divide-y divide-zinc-200 overflow-auto dark:divide-zinc-900">
              {callableCustomers.map((customer) => (
                <CustomerRow
                  key={customer.id}
                  customer={customer}
                  checked={selected.includes(customer.id)}
                  onChange={(checked) => toggleCustomer(customer.id, checked)}
                />
              ))}
              {!callableCustomers.length ? (
                <div className="p-8 text-center text-sm text-zinc-500">
                  No callable customers found. Import leads with phone numbers first.
                </div>
              ) : null}
            </div>
          )}
        </div>

        <aside className="space-y-4">
          <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
            <h2 className="font-semibold">Launch summary</h2>
            <div className="mt-4 grid gap-3 text-sm">
              <Metric label="Selected customers" value={selected.length} />
              <Metric label="Estimated call attempts" value={estimate.calls} />
              <Metric label="Estimated minutes" value={estimate.minutes} />
              <Metric label="Dispatch mode" value="Serialized" />
            </div>
            <label className="mt-5 flex gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
              <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
              <span>I confirm these customers can be contacted and I want to queue this bulk AI calling run.</span>
            </label>
            <Button className="mt-4 w-full" disabled={!ready || createAndStart.isPending} onClick={() => createAndStart.mutate()}>
              <Play className="h-4 w-4" />
              {createAndStart.isPending ? "Creating…" : scheduleType === "SCHEDULED" ? "Create & schedule" : "Create & start bulk calls"}
            </Button>
            {createAndStart.error ? <p className="mt-3 text-sm text-red-600">{createAndStart.error.message}</p> : null}
            {createdCampaign ? (
              <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50 p-3 text-sm text-teal-800 dark:border-teal-900 dark:bg-teal-950/30 dark:text-teal-200">
                Created <Link className="underline" href={`/campaigns/${createdCampaign.id}`}>{createdCampaign.name}</Link> with status {format(createdCampaign.status)}.
              </div>
            ) : null}
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
            <h2 className="font-semibold">Recent bulk runs</h2>
            <div className="mt-3 space-y-3">
              {(campaigns.data ?? []).slice(0, 5).map((campaign) => (
                <Link key={campaign.id} href={`/campaigns/${campaign.id}`} className="block rounded-lg border border-zinc-200 p-3 text-sm transition hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium">{campaign.name}</span>
                    <span className={cn("rounded-full px-2 py-0.5 text-xs", campaign.status === "RUNNING" ? "bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-200" : "bg-zinc-100 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-300")}>{format(campaign.status)}</span>
                  </div>
                  <p className="mt-1 text-xs text-zinc-500">{campaign.metrics.callsCompleted}/{campaign.metrics.callsCreated} calls · {campaign.metrics.targets} targets</p>
                </Link>
              ))}
              {!campaigns.data?.length ? <p className="text-sm text-zinc-500">No bulk runs yet.</p> : null}
            </div>
          </div>
        </aside>
      </section>
    </div>
  );
}

function CustomerRow({ customer, checked, onChange }: { customer: CustomerProfile; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-3 px-4 py-3 text-sm transition hover:bg-zinc-50 dark:hover:bg-zinc-900">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="flex h-9 w-9 items-center justify-center rounded-full bg-teal-50 text-teal-700 dark:bg-teal-950 dark:text-teal-200">
        <PhoneCall className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{customer.name}</span>
        <span className="block truncate text-xs text-zinc-500">{customer.phone} {customer.company ? `· ${customer.company}` : ""}</span>
      </span>
      <span className="rounded-full bg-zinc-100 px-2 py-1 text-xs text-zinc-600 dark:bg-zinc-900 dark:text-zinc-300">{format(customer.leadStatus)}</span>
    </label>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="space-y-1 text-sm"><span className="font-medium">{label}</span>{children}</label>;
}

function SafetyCard({ icon: Icon, title, copy }: { icon: typeof ShieldCheck; title: string; copy: string }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
      <Icon className="h-5 w-5 text-teal-600" />
      <h2 className="mt-3 font-semibold">{title}</h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">{copy}</p>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return <div className="flex items-center justify-between gap-4"><span className="text-zinc-500">{label}</span><span className="font-semibold">{value}</span></div>;
}

const inputClass = "w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950";
function format(value: string) { return value.toLowerCase().replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase()); }
