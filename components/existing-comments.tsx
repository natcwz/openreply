"use client";

import { useState } from "react";
import { AiOffNotice, type AiWorkspace } from "@/components/campaign-ai-replies";
import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";

/** Matches the longest look back the API accepts, and any real post's age. */
export const ALL_COMMENTS_DAYS = 3650;

const PERIODS: Array<{ days: number; name: StaticMessageKey }> = [
  { days: 7, name: "Last 7 days" },
  { days: 30, name: "Last 30 days" },
  { days: 90, name: "Last 90 days" },
  { days: 365, name: "Last 12 months" },
  { days: ALL_COMMENTS_DAYS, name: "All comments" },
];

type Sample = {
  id: string;
  text: string;
  username: string | null;
  tooOldForDm: boolean;
};
type Found = {
  recent: number;
  old: number;
  truncatedAt: number | null;
  samples: Sample[];
  answered: number;
  followedUp: number;
  answeredSamples: Sample[];
};
type Preview = { reply?: string; problem?: string | null; busy?: boolean };

export type CommentFilter = {
  instagramAccountId: string;
  postId: string | null;
  matchAnyWord: boolean;
  keywords: string[];
  wholeWordMatch: boolean;
  automationId?: string;
};

const FIELD =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none";

/** Settings for answering comments that were there before the campaign. */
export default function ExistingComments({
  lookbackDays,
  onLookbackChange,
  oldReply,
  onOldReplyChange,
  followUp,
  filter,
  usualReply,
  hasDm,
  ai,
}: {
  lookbackDays: number;
  onLookbackChange: (days: number) => void;
  oldReply: string;
  onOldReplyChange: (value: string) => void;
  /** One more public reply for comments that were already answered. */
  followUp: {
    enabled: boolean;
    onToggle: (on: boolean) => void;
    text: string;
    onTextChange: (value: string) => void;
    /** When the saved follow-up was asked for; null when there is none. */
    since: string | null;
    restart: boolean;
    onRestartChange: (restart: boolean) => void;
  };
  filter: CommentFilter;
  /** What a comment from the last 7 days gets: public reply, else the DM. */
  usualReply: { channel: "public" | "dm"; template: string };
  hasDm: boolean;
  ai: { enabled: boolean; instructions: string; workspace: AiWorkspace | null };
}) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Kept with the search it answers, so changing the campaign hides old results.
  const [result, setResult] = useState<{ key: string; found: Found } | null>(null);
  const [previews, setPreviews] = useState<Record<string, Preview>>({});

  const periods = PERIODS.some((p) => p.days === lookbackDays)
    ? PERIODS
    : [{ days: lookbackDays, name: null }, ...PERIODS];
  const hasOlder = lookbackDays > 7;
  const searchKey = JSON.stringify([filter, lookbackDays]);
  const found = result?.key === searchKey ? result.found : null;
  const canSearch =
    Boolean(filter.postId && filter.instagramAccountId) &&
    (filter.matchAnyWord || filter.keywords.length > 0);

  async function post(url: string, body: unknown) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    if (!payload.success) throw new Error(payload.error);
    return payload.data;
  }

  async function search() {
    setBusy(true);
    setError("");
    setPreviews({});
    try {
      const data = await post("/api/instagram/existing-comments", { ...filter, lookbackDays });
      setResult({ key: searchKey, found: data });
    } catch (caught) {
      setError((caught as Error).message);
    }
    setBusy(false);
  }

  function replyFor(sample: Sample) {
    if (found?.answeredSamples.includes(sample))
      return { channel: "public" as const, template: followUp.text };
    return sample.tooOldForDm ? { channel: "public" as const, template: oldReply } : usualReply;
  }

  async function preview(sample: Sample) {
    setError("");
    setPreviews((all) => ({ ...all, [sample.id]: { busy: true } }));
    try {
      const data = await post("/api/ai-replies", {
        ...replyFor(sample),
        comment: sample.text,
        campaignInstructions: ai.instructions,
      });
      setPreviews((all) => ({ ...all, [sample.id]: data }));
    } catch (caught) {
      setError((caught as Error).message);
      setPreviews((all) => ({ ...all, [sample.id]: {} }));
    }
  }

  function renderSample(sample: Sample) {
    const shown = previews[sample.id] ?? {};
    return (
      <div key={sample.id} className="space-y-1 rounded-lg border border-border bg-surface p-3">
        <p className="break-words text-sm text-foreground">
          {sample.username && <strong>@{sample.username} </strong>}
          {sample.text}
        </p>
        {shown.reply && (
          <p className="whitespace-pre-wrap break-words text-sm text-accent">↳ {shown.reply}</p>
        )}
        {shown.problem && (
          <p className="text-warning">{t("The AI did not give a usable reply, so your original message would be sent.")}</p>
        )}
        {ai.enabled && (
          <button
            type="button"
            onClick={() => preview(sample)}
            disabled={
              shown.busy ||
              !ai.workspace?.ready ||
              !sample.text.trim() ||
              !replyFor(sample).template.trim()
            }
            className="font-medium text-accent hover:underline disabled:opacity-50"
          >
            {shown.busy ? t("Writing a reply…") : t("Preview AI reply")}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="mt-3 space-y-4">
      <label className="block space-y-1 text-xs text-muted">
        <span className="font-medium text-foreground">{t("1. How far back?")}</span>
        <select
          className={FIELD}
          value={lookbackDays}
          onChange={(event) => onLookbackChange(Number(event.target.value))}
        >
          {periods.map(({ days, name }) => (
            <option key={days} value={days}>
              {name ? t(name) : t("Last {days} days", { days })}
            </option>
          ))}
        </select>
      </label>

      <div className="space-y-2 text-xs text-muted">
        <p className="font-medium text-foreground">{t("2. What will they get?")}</p>
        <p>{t("Comments up to 7 days old get the same replies as new comments.")}</p>
        {hasOlder && (
          <label className="block space-y-1">
            <span>{t("Older comments only get this public reply, because Instagram does not allow a DM after 7 days:")}</span>
            <textarea
              rows={3}
              maxLength={1000}
              className={`${FIELD} resize-none`}
              value={oldReply}
              placeholder={t("e.g. Thanks for your comment! Comment again and I'll DM you the link.")}
              onChange={(event) => {
                onOldReplyChange(event.target.value);
                setPreviews({});
              }}
            />
            <span className="block">{t("Do not write that you sent a DM.")}</span>
            {hasDm && !filter.matchAnyWord && filter.keywords[0] && (
              <span className="block">
                {t("If you ask them to comment again, tell them to include “{word}”, so they get the DM.", { word: filter.keywords[0] })}
              </span>
            )}
          </label>
        )}
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={followUp.enabled}
            onChange={(event) => followUp.onToggle(event.target.checked)}
          />
          <span className="text-foreground">{t("Also follow up on comments I already answered")}</span>
        </label>
        {followUp.enabled && (
          <div className="space-y-1">
            <textarea
              rows={3}
              maxLength={1000}
              aria-label={t("Follow-up to answered comments")}
              className={`${FIELD} resize-none`}
              value={followUp.text}
              placeholder={t("e.g. Did you get a chance to try it? Tell me how it went!")}
              onChange={(event) => {
                followUp.onTextChange(event.target.value);
                setPreviews({});
              }}
            />
            <span className="block">
              {t("Each one gets this as one more public reply, with no DM. Comments answered after you save are left alone.")}
            </span>
            {followUp.since && (
              <>
                <span className="block">
                  {t("Now following up on comments answered before {date}.", {
                    date: new Date(followUp.since).toLocaleString(locale),
                  })}
                </span>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={followUp.restart}
                    onChange={(event) => followUp.onRestartChange(event.target.checked)}
                  />
                  <span>{t("Start again when I save, so everyone answered so far gets another follow-up")}</span>
                </label>
              </>
            )}
          </div>
        )}
        {ai.enabled ? (
          ai.workspace && !(ai.workspace.enabled && ai.workspace.ready) ? (
            <AiOffNotice workspace={ai.workspace} />
          ) : (
            <p>{t("AI adapts each reply to what the person wrote. Give it facts and tone under AI replies, below.")}</p>
          )
        ) : (
          <p>{t("AI is off for this campaign, so everyone gets the same text. Turn it on under AI replies, below.")}</p>
        )}
      </div>

      <div className="space-y-2 text-xs text-muted">
        <p className="font-medium text-foreground">{t("3. Check before you go live")}</p>
        <button
          type="button"
          onClick={search}
          disabled={busy || !canSearch}
          className="w-full rounded-lg border border-border py-2 text-sm text-foreground hover:border-border-hover disabled:opacity-50"
        >
          {busy ? t("Looking…") : t("Find these comments")}
        </button>
        {!canSearch && <p>{t("Pick a specific post and your words above first.")}</p>}
        <div aria-live="polite" className="space-y-2">
          {error && <p className="text-error">{error}</p>}
          {found && (
            <>
              <p className="text-sm font-medium text-foreground">
                {t("Unanswered comments found: {count}", { count: found.recent + found.old })}
              </p>
              <p>{t("Up to 7 days old: {recent}. Older: {old}.", { recent: found.recent, old: found.old })}</p>
              {found.truncatedAt && (
                <p className="text-warning">
                  {t("This post has many comments. Only the newest {count} are checked.", { count: found.truncatedAt })}
                </p>
              )}
              {found.samples.map(renderSample)}
              {followUp.enabled && (
                <>
                  <p className="text-sm font-medium text-foreground">
                    {t("Already answered: {count}. Followed up so far: {done}.", {
                      count: found.answered,
                      done: found.followedUp,
                    })}
                  </p>
                  {found.answeredSamples.map(renderSample)}
                </>
              )}
            </>
          )}
          <p>
            {followUp.enabled
              ? t("Replies start when you go live, oldest first and a few at a time. Follow-ups go out after the unanswered comments.")
              : t("Replies start when you go live, oldest first and a few at a time. Comments you already answered are skipped.")}
          </p>
        </div>
      </div>
    </div>
  );
}
