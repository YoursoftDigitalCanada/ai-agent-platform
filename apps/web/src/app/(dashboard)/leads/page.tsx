"use client";

import type { LeadSource, LeadStatus } from "@ai-agent-platform/types";
import { useQuery } from "@tanstack/react-query";
import { MessageSquareText, Search, UsersRound } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, cn } from "@ai-agent-platform/ui";
import { EmptyState } from "@/components/layout/empty-state";
import { PageHeader } from "@/components/layout/page-header";
import { SkeletonBlock } from "@/components/layout/page-loader";
import { authApi } from "@/lib/auth-api";

const statuses: Array<"ALL" | LeadStatus> = [
  "ALL",
  "NEW",
  "CONTACTED",
  "QUALIFIED",
  "BOOKED",
  "CUSTOMER",
  "LOST",
  "CLOSED",
];
const sources: Array<"ALL" | LeadSource> = [
  "ALL",
  "VOICE",
  "CHAT",
  "WIDGET",
  "MANUAL",
  "IMPORT",
  "AI_AGENT",
];

export default function LeadsPage() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"ALL" | LeadStatus>("ALL");
  const [source, setSource] = useState<"ALL" | LeadSource>("ALL");
  const leads = useQuery({
    queryKey: ["leads", { search, status, source }],
    queryFn: () =>
      authApi.leads({
        limit: 100,
        search: search.trim() || undefined,
        status: status === "ALL" ? undefined : status,
        source: source === "ALL" ? undefined : source,
      }),
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Leads"
        description="Contacts captured by voice agents, chat, widgets, and booking tools."
      />
      <section className="grid gap-3 rounded-md border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950 md:grid-cols-[1fr_180px_180px]">
        <label className="relative">
          <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-zinc-400" />
          <input
            className="h-10 w-full rounded-md border border-zinc-200 bg-white pl-9 pr-3 text-sm dark:border-zinc-800 dark:bg-zinc-950"
            placeholder="Search name, phone, email, or company"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <select
          className="h-10 rounded-md border border-zinc-200 bg-white px-3 text-sm dark:border-zinc-800 dark:bg-zinc-950"
          value={status}
          onChange={(event) => setStatus(event.target.value as "ALL" | LeadStatus)}
        >
          {statuses.map((value) => (
            <option key={value} value={value}>
              {value === "ALL" ? "All statuses" : label(value)}
            </option>
          ))}
        </select>
        <select
          className="h-10 rounded-md border border-zinc-200 bg-white px-3 text-sm dark:border-zinc-800 dark:bg-zinc-950"
          value={source}
          onChange={(event) => setSource(event.target.value as "ALL" | LeadSource)}
        >
          {sources.map((value) => (
            <option key={value} value={value}>
              {value === "ALL" ? "All sources" : label(value)}
            </option>
          ))}
        </select>
      </section>
      {leads.error ? (
        <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {leads.error instanceof Error ? leads.error.message : "Unable to load leads."}
        </div>
      ) : null}
      <section className="overflow-hidden rounded-md border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-left text-sm">
            <thead className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-800">
              <tr>
                <th className="px-6 py-3">Contact</th>
                <th className="px-6 py-3">Phone</th>
                <th className="px-6 py-3">Source</th>
                <th className="px-6 py-3">Status</th>
                <th className="px-6 py-3">Agent</th>
                <th className="px-6 py-3">Score</th>
                <th className="px-6 py-3">Last interaction</th>
                <th className="px-6 py-3">SMS</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {leads.isLoading ? (
                <tr>
                  <td className="p-6" colSpan={8}>
                    <SkeletonBlock className="h-24" />
                  </td>
                </tr>
              ) : null}
              {leads.data?.data.map((lead) => (
                <tr key={lead.id}>
                  <td className="px-6 py-4">
                    <div className="font-medium">{lead.contact.name}</div>
                    <div className="mt-1 text-xs text-zinc-500">
                      {lead.contact.email ?? lead.contact.company ?? "No email"}
                    </div>
                  </td>
                  <td className="px-6 py-4">{lead.contact.phone ?? "—"}</td>
                  <td className="px-6 py-4">{label(lead.source)}</td>
                  <td className="px-6 py-4">
                    <span
                      className={cn(
                        "rounded-full bg-teal-50 px-2 py-1 text-xs font-medium text-teal-700 dark:bg-teal-950 dark:text-teal-300",
                      )}
                    >
                      {label(lead.status)}
                    </span>
                  </td>
                  <td className="px-6 py-4">{lead.agent?.name ?? "—"}</td>
                  <td className="px-6 py-4">{lead.score}</td>
                  <td className="px-6 py-4 text-zinc-500">
                    {new Date(lead.lastInteractionAt ?? lead.createdAt).toLocaleString()}
                  </td>
                  <td className="px-6 py-4">
                    <Button variant="outline" size="sm" asChild>
                      <Link href="/communications">
                        <MessageSquareText className="h-4 w-4" />
                        Conversation
                      </Link>
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!leads.isLoading && leads.data?.data.length === 0 ? (
          <div className="p-6">
            <EmptyState
              icon={UsersRound}
              title="No leads yet"
              description="Qualified contacts and successful voice bookings will appear here."
            />
          </div>
        ) : null}
      </section>
    </div>
  );
}

function label(value: string) {
  return value
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/^./, (character) => character.toUpperCase());
}
