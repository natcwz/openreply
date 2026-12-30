"use client";

import { useEffect, useState } from "react";
import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";

type Provider = "API" | "CLAUDE_PLAN";
type Settings = {
  aiRepliesEnabled: boolean;
  aiReplyProvider: Provider;
  aiReplyInstructions: string;
};
type Loaded = {
  settings: Settings;
  available: Record<Provider, boolean>;
  canManage: boolean;
};
type Preview = { reply: string; problem: "failed" | "rejected" | null };

const PROVIDERS: Array<{
  value: Provider;
  name: StaticMessageKey;
  help: StaticMessageKey;
  missing: StaticMessageKey;
}> = [
  {
    value: "API",
    name: "Anthropic API key",
    help: "Billed per reply to your Anthropic account.",
    missing: "Not set up. Add ANTHROPIC_API_KEY to .env, then restart OpenReply.",
  },
  {
    value: "CLAUDE_PLAN",
    name: "My Claude plan",
    help: "Uses the claude command signed in on this computer. Only for your own Instagram accounts.",
    missing: "Not set up. Add AI_ALLOW_CLAUDE_PLAN=true to .env, then restart OpenReply.",
  },
];

const FIELD =
  "mt-2 w-full rounded border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-accent disabled:opacity-60";

async function request(method: string, body?: unknown) {
  const response = await fetch("/api/ai-replies", {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  if (!payload.success) throw new Error(payload.error);
  return payload.data;
}

export default function AiRepliesPage() {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [busy, setBusy] = useState<"save" | "preview" | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [template, setTemplate] = useState("");
  const [comment, setComment] = useState("");
  const [channel, setChannel] = useState<"public" | "dm">("public");
  const [preview, setPreview] = useState<Preview | null>(null);

  useEffect(() => {
    request("GET")
      .then((data: Loaded) => {
        setLoaded(data);
        setSettings(data.settings);
      })
      .catch((error) => setNotice({ error: true, text: error.message }));
  }, []);

  const noticeLine = notice && (
    <p role={notice.error ? "alert" : "status"} className={`text-sm ${notice.error ? "text-error" : "text-success"}`}>
      {notice.text}
    </p>
  );
  if (!loaded || !settings)
    return <div className="panel mx-auto max-w-2xl rounded p-6">{noticeLine ?? t("Loading…")}</div>;

  const { available, canManage } = loaded;
  const ready = available[settings.aiReplyProvider];
  const unsaved = JSON.stringify(settings) !== JSON.stringify(loaded.settings);

  function change(next: Partial<Settings>) {
    setSettings({ ...settings!, ...next });
    setNotice(null);
    setPreview(null);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const saved = { ...settings!, aiReplyInstructions: settings!.aiReplyInstructions.trim() };
    setBusy("save");
    setNotice(null);
    try {
      await request("PUT", saved);
      setLoaded({ ...loaded!, settings: saved });
      setSettings(saved);
      setNotice({ error: false, text: t("Settings saved. New replies use them right away.") });
    } catch (error) {
      setNotice({ error: true, text: (error as Error).message });
    }
    setBusy(null);
  }

  async function runPreview(event: React.FormEvent) {
    event.preventDefault();
    setBusy("preview");
    setPreview(null);
    setPreviewError("");
    try {
      setPreview(await request("POST", { settings, template, comment, channel }));
    } catch (error) {
      setPreviewError((error as Error).message);
    }
    setBusy(null);
  }

  return (
    <div className="mx-auto max-w-2xl space-y-8">
      <form onSubmit={save} className="panel rounded p-4 sm:p-6">
        <fieldset disabled={!canManage || busy !== null} className="space-y-6">
          <label className="flex items-start justify-between gap-4">
            <span>
              <span className="block text-base font-semibold">{t("Adapt replies with AI")}</span>
              <span className="mt-1 block text-sm text-muted">
                {t("Each reply is adjusted to the comment it answers. When this is off, or the AI fails, your message is sent as you wrote it.")}
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="relative mt-1 h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-muted transition-colors before:absolute before:left-0.5 before:top-0.5 before:h-5 before:w-5 before:rounded-full before:bg-white before:transition-transform checked:bg-accent checked:before:translate-x-5 disabled:cursor-not-allowed disabled:opacity-40"
              checked={settings.aiRepliesEnabled}
              // Off must stay possible after a key is removed.
              disabled={!ready && !settings.aiRepliesEnabled}
              onChange={(event) => change({ aiRepliesEnabled: event.target.checked })}
            />
          </label>

          <fieldset>
            <legend className="text-sm font-medium">{t("AI connection")}</legend>
            <div className="mt-2 space-y-2">
              {PROVIDERS.map(({ value, name, help, missing }) => (
                <label key={value} className="flex items-start gap-3 rounded border border-border p-3">
                  <input
                    type="radio"
                    name="provider"
                    className="mt-1 accent-accent"
                    checked={settings.aiReplyProvider === value}
                    onChange={() => change({ aiReplyProvider: value })}
                  />
                  <span className="text-sm">
                    <span className="block font-medium">{t(name)}</span>
                    <span className="block text-muted">{t(help)}</span>
                    {!available[value] && <span className="block text-warning">{t(missing)}</span>}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <label className="block text-sm font-medium">
            {t("Tone and instructions")}
            <textarea
              rows={5}
              maxLength={1000}
              className={FIELD}
              placeholder={t("Example: Friendly and short. Use one emoji at most. Reply in the commenter's language.")}
              value={settings.aiReplyInstructions}
              onChange={(event) => change({ aiReplyInstructions: event.target.value })}
            />
            <span className="mt-1 block font-normal text-muted">
              {t("You can also add facts the AI may use, such as sizes or opening hours. They can appear in public replies.")}
            </span>
          </label>

          <button
            type="submit"
            disabled={!unsaved}
            className="rounded bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {busy === "save" ? t("Saving…") : t("Save changes")}
          </button>
        </fieldset>
        <div className="mt-3">
          {canManage ? noticeLine : <p className="text-sm text-muted">{t("Only admins and owners can change these settings.")}</p>}
        </div>
      </form>

      {canManage && (
        <form onSubmit={runPreview} className="panel space-y-4 rounded p-4 sm:p-6">
          <div>
            <h2 className="text-base font-semibold">{t("Try a sample")}</h2>
            <p className="mt-1 text-sm text-muted">
              {t("Uses the settings above, even before you save. Nothing is sent to Instagram.")}
            </p>
          </div>
          <label className="block text-sm font-medium">
            {t("Your message")}
            <textarea required rows={3} maxLength={1000} className={FIELD} value={template}
              placeholder={t("Thanks for your comment! I sent you the details.")}
              onChange={(event) => setTemplate(event.target.value)} />
          </label>
          <label className="block text-sm font-medium">
            {t("Sample comment")}
            <textarea required rows={2} maxLength={2200} className={FIELD} value={comment}
              placeholder={t("This would be perfect for my mum's birthday!")}
              onChange={(event) => setComment(event.target.value)} />
          </label>
          <label className="block text-sm font-medium">
            {t("Reply type")}
            <select className={FIELD} value={channel}
              onChange={(event) => setChannel(event.target.value as "public" | "dm")}>
              <option value="public">{t("Public reply under the post")}</option>
              <option value="dm">{t("Private DM")}</option>
            </select>
          </label>
          <button
            type="submit"
            disabled={busy !== null || !ready || !template.trim() || !comment.trim()}
            className="rounded border border-border px-4 py-2 text-sm font-medium hover:bg-surface-hover disabled:opacity-50"
          >
            {busy === "preview" ? t("Writing a reply…") : t("Preview reply")}
          </button>
          <div aria-live="polite" className="space-y-2">
            {previewError && <p className="text-sm text-error">{previewError}</p>}
            {preview && (
              <>
                <p className="whitespace-pre-wrap break-words rounded border border-border bg-surface p-3 text-sm">{preview.reply}</p>
                {preview.problem && (
                  <p className="text-sm text-warning">
                    {preview.problem === "failed"
                      ? t("The AI could not be reached, so your original message would be sent. Check the server log for the reason.")
                      : t("The AI's reply broke a safety rule, so your original message would be sent.")}
                  </p>
                )}
              </>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
