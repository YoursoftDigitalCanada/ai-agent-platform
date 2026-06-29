"use client";

import { BadgeCheck, CalendarClock, MessageCircle, PhoneIncoming, PhoneOutgoing, RefreshCw, Star } from "lucide-react";
import type { ComponentType } from "react";

const strategies: Array<{
  title: string;
  context: string;
  behavior: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  tone: string;
}> = [
  {
    title: "Inbound receptionist",
    context: "Customer calls your business",
    behavior: "Welcomes the caller, understands intent, answers questions, books appointments, and uses memory naturally.",
    icon: PhoneIncoming,
    tone: "from-emerald-500/15 to-teal-500/10 text-emerald-700 dark:text-emerald-300",
  },
  {
    title: "Inbound support",
    context: "Known customer / returning caller",
    behavior: "Recognizes the customer, uses recent summaries and timeline context, and avoids stale or low-confidence details.",
    icon: MessageCircle,
    tone: "from-sky-500/15 to-cyan-500/10 text-sky-700 dark:text-sky-300",
  },
  {
    title: "Outbound lead qualification",
    context: "Lead follow-up or campaign call",
    behavior: "Starts as the caller, confirms the person, explains why it is calling, qualifies the lead, and can book an appointment.",
    icon: PhoneOutgoing,
    tone: "from-violet-500/15 to-fuchsia-500/10 text-violet-700 dark:text-violet-300",
  },
  {
    title: "Appointment reminder",
    context: "Reminder workflow",
    behavior: "Mentions the upcoming appointment first, confirms attendance, and helps reschedule when needed.",
    icon: CalendarClock,
    tone: "from-amber-500/15 to-orange-500/10 text-amber-700 dark:text-amber-300",
  },
  {
    title: "Review request",
    context: "Post-service follow-up",
    behavior: "Thanks the customer, asks for feedback, and handles unhappy customers without pushing for a review.",
    icon: Star,
    tone: "from-rose-500/15 to-pink-500/10 text-rose-700 dark:text-rose-300",
  },
  {
    title: "Quote / re-engagement",
    context: "Quote follow-up, missed callback, or old customer",
    behavior: "Reopens the conversation politely, references only relevant recent context, and avoids sounding creepy.",
    icon: RefreshCw,
    tone: "from-indigo-500/15 to-blue-500/10 text-indigo-700 dark:text-indigo-300",
  },
];

export function PromptOrchestrationPanel() {
  return (
    <section className="rounded-md border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div>
          <div className="inline-flex items-center gap-2 rounded-full border border-teal-200 bg-teal-50 px-3 py-1 text-xs font-medium text-teal-800 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-200">
            <BadgeCheck className="h-3.5 w-3.5" aria-hidden />
            Prompt Engine active
          </div>
          <h2 className="mt-3 text-base font-semibold">Prompt orchestration</h2>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-zinc-500 dark:text-zinc-400">
            The system prompt below is only the agent’s base personality and business rules. At call time,
            the Prompt Engine automatically selects the correct inbound or outbound strategy based on call
            direction, lead, campaign, appointment, customer memory, and workflow reason.
          </p>
        </div>
        <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-xs leading-5 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/50 dark:text-zinc-300">
          <p className="font-semibold text-zinc-900 dark:text-zinc-100">Runtime flow</p>
          <p>Call context → Prompt strategy → Memory → Realtime AI</p>
        </div>
      </div>

      <div className="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {strategies.map((strategy) => {
          const Icon = strategy.icon;
          return (
            <article
              key={strategy.title}
              className="rounded-xl border border-zinc-200 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-900/30"
            >
              <div className={`inline-flex rounded-lg bg-gradient-to-br p-2 ${strategy.tone}`}>
                <Icon className="h-4 w-4" aria-hidden />
              </div>
              <h3 className="mt-3 text-sm font-semibold">{strategy.title}</h3>
              <p className="mt-1 text-xs font-medium uppercase tracking-wide text-zinc-400">
                {strategy.context}
              </p>
              <p className="mt-2 text-xs leading-5 text-zinc-500 dark:text-zinc-400">
                {strategy.behavior}
              </p>
            </article>
          );
        })}
      </div>
    </section>
  );
}

