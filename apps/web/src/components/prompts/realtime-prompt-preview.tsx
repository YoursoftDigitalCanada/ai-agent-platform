"use client";

import type { RealtimePromptPreviewResult } from "@ai-agent-platform/types";
import { Button } from "@ai-agent-platform/ui";
import { Copy } from "lucide-react";
import { useState } from "react";

type Tab = "layers" | "final" | "variables" | "warnings";

export function RealtimePromptPreview({ preview }: { preview: RealtimePromptPreviewResult }) {
  const [tab, setTab] = useState<Tab>("layers");

  return (
    <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h3 className="text-sm font-semibold">Realtime prompt preview</h3>
          <p className="mt-1 text-xs text-zinc-500">
            {preview.promptType} · {preview.version}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => navigator.clipboard.writeText(preview.finalInstructions)}
        >
          <Copy className="h-4 w-4" aria-hidden />
          Copy final prompt
        </Button>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {(["layers", "final", "variables", "warnings"] as const).map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => setTab(value)}
            className={`rounded-full px-3 py-1 text-xs font-medium ${
              tab === value
                ? "bg-teal-600 text-white"
                : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
            }`}
          >
            {label(value)}
          </button>
        ))}
      </div>

      {tab === "layers" ? (
        <div className="mt-4 space-y-3">
          {preview.layers.map((layer) => (
            <details
              key={layer.key}
              open={layer.enabled}
              className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
            >
              <summary className="cursor-pointer text-sm font-medium">
                {layer.title}
                <span className="ml-2 text-xs font-normal text-zinc-500">
                  {layer.source} · {layer.enabled ? "enabled" : "empty"}
                </span>
              </summary>
              <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-zinc-950 p-3 text-xs leading-5 text-zinc-100">
                {layer.content || "—"}
              </pre>
            </details>
          ))}
        </div>
      ) : null}

      {tab === "final" ? (
        <pre className="mt-4 max-h-[520px] overflow-auto whitespace-pre-wrap rounded-lg bg-zinc-950 p-4 text-xs leading-5 text-zinc-100">
          {preview.finalInstructions}
        </pre>
      ) : null}

      {tab === "variables" ? (
        <pre className="mt-4 max-h-[520px] overflow-auto rounded-lg bg-zinc-950 p-4 text-xs leading-5 text-zinc-100">
          {JSON.stringify(preview.variables, null, 2)}
        </pre>
      ) : null}

      {tab === "warnings" ? (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          {preview.warnings.length ? (
            <ul className="list-inside list-disc space-y-1">
              {preview.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : (
            <p>No preview warnings.</p>
          )}
        </div>
      ) : null}
    </section>
  );
}

function label(value: string) {
  return value.replaceAll("_", " ").replace(/^./, (character) => character.toUpperCase());
}
