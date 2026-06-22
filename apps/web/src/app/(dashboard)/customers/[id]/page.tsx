"use client";
import type { CustomerLeadStatus } from "@ai-agent-platform/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import type React from "react";
import { PageHeader } from "@/components/layout/page-header";
import { authApi } from "@/lib/auth-api";

export default function CustomerPage() {
  const id = useParams<{ id: string }>().id; const client = useQueryClient();
  const customer = useQuery({ queryKey: ["customer", id], queryFn: () => authApi.customer(id) });
  const update = useMutation({ mutationFn: (leadStatus: CustomerLeadStatus) => authApi.updateCustomer(id, { leadStatus }), onSuccess: () => client.invalidateQueries({ queryKey: ["customer", id] }) });
  if (!customer.data) return <div className="h-96 animate-pulse bg-zinc-100 dark:bg-zinc-900" />;
  const value = customer.data;
  return <div className="space-y-8"><PageHeader title={value.name} description={[value.phone, value.email, value.company].filter(Boolean).join(" · ")} />
    <section className="grid border-y border-zinc-200 py-5 dark:border-zinc-800 sm:grid-cols-3 lg:grid-cols-6">{[["Calls",value.totalCalls],["Appointments",value.totalAppointments],["Conversations",value.totalConversations],["Messages",value.totalMessages],["AI interactions",value.totalAiInteractions],["First seen",date(value.firstSeenAt)]].map(([label,metric]) => <div key={label} className="px-4 py-2"><p className="text-xs uppercase text-zinc-500">{label}</p><p className="mt-1 text-xl font-semibold">{metric}</p></div>)}</section>
    <div className="grid gap-10 lg:grid-cols-[320px_1fr]"><aside className="space-y-5"><div><label className="text-xs uppercase text-zinc-500">Lead status</label><select className="mt-2 h-10 w-full border-b bg-transparent" value={value.leadStatus} onChange={(event) => update.mutate(event.target.value as CustomerLeadStatus)}>{["NEW","CONTACTED","QUALIFIED","BOOKED","CUSTOMER","LOST"].map((status) => <option key={status}>{status}</option>)}</select></div><Info label="Phone" value={value.phone} /><Info label="Email" value={value.email} /><Info label="Company" value={value.company} /><Info label="Last contact" value={date(value.lastContactAt)} /><Info label="Notes" value={value.notes} /></aside>
      <main className="space-y-8"><Section title="Appointments">{value.contact?.appointments?.length ? value.contact.appointments.map((item) => <div key={item.id} className="flex justify-between border-b py-3 text-sm"><span>{item.title}</span><span className="text-zinc-500">{item.status} · {date(item.startTime)}</span></div>) : <Muted />}</Section><Section title="Communications">{value.contact?.communicationThreads?.length ? value.contact.communicationThreads.map((thread) => <div key={thread.id} className="flex justify-between border-b py-3 text-sm"><span>{thread.channel}</span><span className="text-zinc-500">{thread.messages.length} recent messages</span></div>) : <Muted />}</Section></main></div>
  </div>;
}
function Section({ title, children }: { title: string; children: React.ReactNode }) { return <section><h2 className="text-lg font-semibold">{title}</h2><div className="mt-3">{children}</div></section>; }
function Info({ label, value }: { label: string; value?: string | null }) { return <div><p className="text-xs uppercase text-zinc-500">{label}</p><p className="mt-1 text-sm">{value || "—"}</p></div>; }
function Muted() { return <p className="py-4 text-sm text-zinc-500">No activity yet.</p>; }
function date(value: string | null) { return value ? new Intl.DateTimeFormat("en-CA", { dateStyle: "medium" }).format(new Date(value)) : "—"; }
