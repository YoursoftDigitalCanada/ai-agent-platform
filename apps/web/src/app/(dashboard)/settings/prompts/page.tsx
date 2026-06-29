"use client";

import { PromptTemplateManager } from "@/components/agents/prompt-template-manager";

export default function PromptSettingsPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Prompt templates</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-zinc-500 dark:text-zinc-400">
          Manage the database-driven prompts your AI employees use for inbound calls, outbound calls,
          reminders, reviews, callbacks, and follow-ups. Clone a platform default to create a tenant-specific
          version, then publish it when ready.
        </p>
      </div>
      <PromptTemplateManager />
    </div>
  );
}
