"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";

export type AiSample = {
  label: StaticMessageKey;
  channel: "public" | "dm";
  template: string;
};
type Result = { label: StaticMessageKey; reply: string; problem: string | null };

const FIELD =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none resize-none";

export type AiWorkspace = { enabled: boolean; ready: boolean };

/** Whether the workspace has AI replies turned on and connected. */
export function useAiWorkspace(): AiWorkspace | null {
  const [workspace, setWorkspace] = useState<AiWorkspace | null>(null);
  useEffect(() => {
    const load = () =>
      fetch("/api/ai-replies")
        .then((response) => response.json())
        .then(({ success, data }) => {
          if (!success) return;
          const { settings, available } = data;
          setWorkspace({
            enabled: settings.aiRepliesEnabled,
            ready: available[settings.aiReplyProvider],
          });
        })
        .catch(() => {});
    void load();
    // Picks up a change made on the AI replies page in another tab.
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);
  return workspace;
}

export function AiOffNotice({ workspace }: { workspace: AiWorkspace | null }) {
  const { t } = useI18n();
  if (!workspace || (workspace.enabled && workspace.ready)) return null;
  return (
    <p className="text-xs text-warning">
      {t("AI replies are off for the whole workspace, so messages are sent as written.")}{" "}
      {/* A new tab, so a half-written campaign is not lost. */}
      <Link href="/ai-replies" target="_blank" className="font-medium underline">{t("Set up AI replies")}</Link>
    </p>
  );
}

/** A campaign's own AI instructions, with a preview built from its messages. */
export default function CampaignAiReplies({
  instructions,
  onInstructionsChange,
  samples,
  workspace,
}: {
  instructions: string;
  onInstructionsChange: (value: string) => void;
  samples: AiSample[];
  workspace: AiWorkspace | null;
}) {
  const { t } = useI18n();
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  const [error, setError] = useState("");

  async function preview() {
    setBusy(true);
    setResults([]);
    setError("");
    try {
      setResults(
        await Promise.all(
          samples.map(async ({ label, channel, template }) => {
            const response = await fetch("/api/ai-replies", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ channel, template, comment, campaignInstructions: instructions }),
            });
            const payload = await response.json();
            if (!payload.success) throw new Error(payload.error);
            return { label, ...payload.data };
          })
        )
      );
    } catch (caught) {
      setError((caught as Error).message);
    }
    setBusy(false);
  }

  return (
    <div className="mt-3 space-y-3">
      <AiOffNotice workspace={workspace} />
      <label className="block space-y-1 text-xs text-muted">
        <span>{t("Instructions for this campaign (optional)")}</span>
        <textarea
          rows={3}
          maxLength={1000}
          className={FIELD}
          value={instructions}
          placeholder={t("e.g. The recipe is vegan and takes 20 minutes.")}
          onChange={(event) => {
            onInstructionsChange(event.target.value);
            setResults([]);
          }}
        />
        <span className="block">{t("Added to your workspace's tone and instructions. These win if they disagree.")}</span>
      </label>
      <label className="block space-y-1 text-xs text-muted">
        <span>{t("Sample comment")}</span>
        <textarea
          rows={2}
          maxLength={2200}
          className={FIELD}
          value={comment}
          placeholder={t("This would be perfect for my mum's birthday!")}
          onChange={(event) => {
            setComment(event.target.value);
            setResults([]);
          }}
        />
      </label>
      <button
        type="button"
        onClick={preview}
        disabled={busy || !workspace?.ready || !comment.trim() || samples.length === 0}
        className="w-full rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground disabled:opacity-50"
      >
        {busy ? t("Writing a reply…") : t("Preview reply")}
      </button>
      <div aria-live="polite" className="space-y-2">
        {samples.length === 0 && (
          <p className="text-xs text-muted">{t("Write a message in this campaign to preview it.")}</p>
        )}
        {error && <p className="text-xs text-error">{error}</p>}
        {results.map(({ label, reply, problem }) => (
          <div key={label} className="rounded-lg border border-border bg-surface p-3">
            <p className="text-xs text-muted">{t(label)}</p>
            <p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">{reply}</p>
            {problem && (
              <p className="mt-1 text-xs text-warning">
                {problem === "failed"
                  ? t("The AI could not be reached, so your original message would be sent. Check the server log for the reason.")
                  : t("The AI's reply broke a safety rule, so your original message would be sent.")}
              </p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
