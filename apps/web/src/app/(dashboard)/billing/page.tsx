"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BillableFeature, BillingPlanSummary } from "@ai-agent-platform/types";
import { Button, cn } from "@ai-agent-platform/ui";
import { ArrowUpRight, Check, CreditCard, Gauge, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { SkeletonBlock } from "@/components/layout/page-loader";
import { authApi } from "@/lib/auth-api";

const FEATURE_LABELS: Record<BillableFeature, string> = {
  agents: "Agents",
  voiceMinutes: "Voice minutes",
  sms: "SMS messages",
  knowledgeBases: "Knowledge bases",
};

export default function BillingPage() {
  const queryClient = useQueryClient();
  const subscription = useQuery({
    queryKey: ["billing", "subscription"],
    queryFn: authApi.billingSubscription,
    refetchInterval: 15_000,
  });
  const plans = useQuery({ queryKey: ["billing", "plans"], queryFn: authApi.billingPlans });
  const checkout = useMutation({
    mutationFn: authApi.createBillingCheckout,
    onSuccess: ({ checkoutUrl }) => window.location.assign(checkoutUrl),
  });
  const portal = useMutation({
    mutationFn: authApi.createBillingPortal,
    onSuccess: ({ portalUrl }) => window.location.assign(portalUrl),
  });
  const changeCancellation = useMutation({
    mutationFn: (resume: boolean) =>
      resume ? authApi.resumeBillingSubscription() : authApi.cancelBillingSubscription(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["billing"] }),
  });

  if (subscription.isLoading || plans.isLoading) {
    return <SkeletonBlock className="h-[680px]" />;
  }

  const current = subscription.data;
  const actionError = checkout.error || portal.error || changeCancellation.error;

  return (
    <div className="space-y-8">
      <PageHeader
        title="Billing"
        description="Plan status, current-period usage, and Stripe account controls."
        action={
          current?.status ? (
            <Button variant="outline" onClick={() => portal.mutate()} disabled={portal.isPending}>
              <CreditCard className="h-4 w-4" />
              Manage in Stripe
            </Button>
          ) : undefined
        }
      />

      <section className="overflow-hidden rounded-xl border border-zinc-200 bg-zinc-950 text-white shadow-sm dark:border-zinc-800">
        <div className="grid gap-8 p-7 md:grid-cols-[1fr_auto] md:items-end">
          <div>
            <p className="text-xs font-medium uppercase tracking-[0.18em] text-teal-300">
              Current plan
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <h2 className="text-4xl font-semibold tracking-tight">{current?.plan ?? "FREE"}</h2>
              <Status status={current?.status} cancelAtPeriodEnd={current?.cancelAtPeriodEnd} />
            </div>
            <p className="mt-3 max-w-xl text-sm text-zinc-400">
              {current?.status
                ? `Current billing period ends ${formatDate(current.currentPeriodEnd)}.`
                : "Free usage renews monthly. Upgrade when you need more voice, SMS, or agents."}
            </p>
          </div>
          {current?.status ? (
            <Button
              variant="outline"
              className="border-zinc-700 bg-transparent text-white hover:bg-zinc-900"
              disabled={changeCancellation.isPending}
              onClick={() => changeCancellation.mutate(Boolean(current.cancelAtPeriodEnd))}
            >
              {changeCancellation.isPending ? <RefreshCw className="h-4 w-4 animate-spin" /> : null}
              {current.cancelAtPeriodEnd ? "Resume subscription" : "Cancel at period end"}
            </Button>
          ) : null}
        </div>
      </section>

      <section>
        <div className="mb-4 flex items-center gap-2">
          <Gauge className="h-4 w-4 text-teal-600" />
          <h2 className="text-base font-semibold">Current-period usage</h2>
        </div>
        <div className="divide-y divide-zinc-200 border-y border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {current
            ? (Object.keys(FEATURE_LABELS) as BillableFeature[]).map((feature) => (
                <UsageRow
                  key={feature}
                  label={FEATURE_LABELS[feature]}
                  used={current.usage[feature].used}
                  limit={current.usage[feature].limit}
                />
              ))
            : null}
        </div>
      </section>

      <section>
        <div className="mb-5">
          <h2 className="text-base font-semibold">Available plans</h2>
          <p className="mt-1 text-sm text-zinc-500">
            Checkout opens on Stripe. This page changes only after a verified Stripe webhook.
          </p>
        </div>
        <div className="grid gap-px overflow-hidden rounded-xl border border-zinc-200 bg-zinc-200 dark:border-zinc-800 dark:bg-zinc-800 lg:grid-cols-4">
          {plans.data?.map((plan) => (
            <PlanOption
              key={plan.plan}
              plan={plan}
              current={plan.plan === current?.plan}
              pending={checkout.isPending && checkout.variables === plan.plan}
              onSelect={() =>
                plan.plan !== "FREE" && checkout.mutate(plan.plan as "STARTER" | "PRO" | "AGENCY")
              }
            />
          ))}
        </div>
      </section>

      {actionError ? (
        <p className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          {actionError.message}
        </p>
      ) : null}
    </div>
  );
}

function UsageRow({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const percent = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div className="grid gap-3 py-4 sm:grid-cols-[180px_1fr_110px] sm:items-center">
      <span className="text-sm font-medium">{label}</span>
      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-900">
        <div
          className={cn(
            "h-full rounded-full bg-teal-600 transition-[width] duration-500",
            percent >= 90 && "bg-amber-500",
          )}
          style={{ width: limit === null ? "8%" : `${percent}%` }}
        />
      </div>
      <span className="text-right text-sm tabular-nums text-zinc-500">
        {used.toLocaleString()} / {limit === null ? "Unlimited" : limit.toLocaleString()}
      </span>
    </div>
  );
}

function PlanOption({
  plan,
  current,
  pending,
  onSelect,
}: {
  plan: BillingPlanSummary;
  current: boolean;
  pending: boolean;
  onSelect: () => void;
}) {
  return (
    <div
      className={cn(
        "flex min-h-80 flex-col bg-white p-6 transition-colors dark:bg-zinc-950",
        plan.plan === "PRO" && "bg-teal-50/60 dark:bg-teal-950/20",
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-lg font-semibold">{plan.plan}</h3>
        {current ? (
          <span className="rounded-full bg-teal-100 px-2.5 py-1 text-xs font-medium text-teal-700 dark:bg-teal-950 dark:text-teal-300">
            Current
          </span>
        ) : null}
      </div>
      <div className="mt-6 flex-1 space-y-3">
        {(Object.keys(FEATURE_LABELS) as BillableFeature[]).map((feature) => (
          <div key={feature} className="flex gap-2 text-sm text-zinc-600 dark:text-zinc-400">
            <Check className="mt-0.5 h-4 w-4 shrink-0 text-teal-600" />
            <span>
              {plan.limits[feature] === null
                ? `Unlimited ${FEATURE_LABELS[feature].toLowerCase()}`
                : `${plan.limits[feature].toLocaleString()} ${FEATURE_LABELS[feature].toLowerCase()}`}
            </span>
          </div>
        ))}
      </div>
      <Button
        className="mt-7 w-full"
        variant={plan.plan === "PRO" ? "default" : "outline"}
        disabled={current || plan.plan === "FREE" || !plan.checkoutAvailable || pending}
        onClick={onSelect}
      >
        {pending ? <RefreshCw className="h-4 w-4 animate-spin" /> : <ArrowUpRight className="h-4 w-4" />}
        {current
          ? "Current plan"
          : plan.plan === "FREE"
            ? "Included"
            : plan.checkoutAvailable
              ? `Choose ${title(plan.plan)}`
              : "Coming soon"}
      </Button>
    </div>
  );
}

function Status({
  status,
  cancelAtPeriodEnd,
}: {
  status?: string | null;
  cancelAtPeriodEnd?: boolean;
}) {
  const label = cancelAtPeriodEnd ? "Cancels at period end" : status || "Free";
  return (
    <span className="rounded-full border border-zinc-700 px-3 py-1 text-xs font-medium text-zinc-300">
      {title(label)}
    </span>
  );
}

function title(value: string) {
  return value.toLowerCase().replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));
}
