import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { create, execFile, stdin } = vi.hoisted(() => ({
  create: vi.fn(),
  execFile: vi.fn(),
  stdin: { on: vi.fn(), end: vi.fn() },
}));
vi.mock("node:child_process", () => ({ execFile }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create };
  },
}));

import { adaptReply, type AiReplySettings, campaignAiSettings, isSafeReply, personalizeReply } from "../lib/ai/personalize-reply";

const TEMPLATE = "Hey {username}, here you go: {link}";
const settings: AiReplySettings = {
  aiRepliesEnabled: true,
  aiReplyProvider: "API",
  aiReplyInstructions: "",
};
const ask = (template = TEMPLATE, overrides: Partial<AiReplySettings> = {}) =>
  personalizeReply({ settings: { ...settings, ...overrides }, template, commentText: "is it vegan?", channel: "dm" });
const answer = (text: string, stop_reason = "end_turn") =>
  create.mockResolvedValue({
    stop_reason,
    content: [{ type: "thinking", thinking: "" }, { type: "text", text }],
  });

describe("personalizeReply", () => {
  beforeEach(() => {
    create.mockReset();
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    vi.stubEnv("AI_REPLY_MODEL", "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns the adapted reply, using Haiku 5.5", async () => {
    answer("Good question {username}! It's all here: {link}");
    await expect(ask()).resolves.toBe("Good question {username}! It's all here: {link}");
    expect(create.mock.calls[0][0].model).toBe("claude-haiku-5-5");
  });

  it("is off without an API key", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    await expect(ask()).resolves.toBe(TEMPLATE);
    expect(create).not.toHaveBeenCalled();
  });

  it("is off when the workspace has not turned it on", async () => {
    await expect(ask(TEMPLATE, { aiRepliesEnabled: false })).resolves.toBe(TEMPLATE);
    expect(create).not.toHaveBeenCalled();
  });

  it("passes on the creator's instructions", async () => {
    answer(TEMPLATE);
    await ask(TEMPLATE, { aiReplyInstructions: "Talk like a pirate" });
    expect(create.mock.calls[0][0].system).toContain("Talk like a pirate");
  });

  it("tells the preview why the template is used", async () => {
    const input = { settings, template: TEMPLATE, commentText: "hi", channel: "dm" as const };
    create.mockRejectedValue(new Error("timeout"));
    await expect(adaptReply(input)).resolves.toEqual({ reply: TEMPLATE, problem: "failed" });
    answer("no link");
    await expect(adaptReply(input)).resolves.toEqual({ reply: TEMPLATE, problem: "rejected" });
  });

  it("does not call the API for a template that is only a link", async () => {
    await expect(ask("{link}")).resolves.toBe("{link}");
    expect(create).not.toHaveBeenCalled();
  });

  it("falls back to the template on an error", async () => {
    create.mockRejectedValue(new Error("timeout"));
    await expect(ask()).resolves.toBe(TEMPLATE);
  });

  it.each(["refusal", "max_tokens"])("falls back on stop reason %s", async (reason) => {
    answer("Hi {username} {link}", reason);
    await expect(ask()).resolves.toBe(TEMPLATE);
  });

  it("falls back on unsafe output", async () => {
    answer("Hi {username}, go to evil.com {link}");
    await expect(ask()).resolves.toBe(TEMPLATE);
  });
});

describe("personalizeReply with the claude command", () => {
  const askPlan = () => ask(TEMPLATE, { aiReplyProvider: "CLAUDE_PLAN" });
  const finish = (error: unknown, stdout: string) =>
    execFile.mockImplementation((_cmd, _args, _options, done) => {
      queueMicrotask(() => done(error, stdout));
      return { stdin };
    });
  beforeEach(() => {
    create.mockReset();
    execFile.mockReset();
    stdin.end.mockReset();
    vi.stubEnv("AI_ALLOW_CLAUDE_PLAN", "true");
    vi.stubEnv("ANTHROPIC_API_KEY", "secret");
    vi.stubEnv("ENCRYPTION_KEY", "secret");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is off unless the server allows it", async () => {
    vi.stubEnv("AI_ALLOW_CLAUDE_PLAN", "");
    await expect(askPlan()).resolves.toBe(TEMPLATE);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("uses the command with no tools, and keeps secrets and the comment out of it", async () => {
    finish(null, JSON.stringify({ result: "Yes {username}: {link}", stop_reason: "end_turn" }));
    await expect(askPlan()).resolves.toBe("Yes {username}: {link}");

    const [command, args, options] = execFile.mock.calls[0];
    expect(command).toBe("claude");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args.join(" ")).not.toContain("is it vegan?");
    expect(stdin.end.mock.calls[0][0]).toContain("is it vegan?");
    expect(Object.values(options.env)).not.toContain("secret");
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing command", { code: "ENOENT" }, ""],
    ["a timeout", { killed: true }, ""],
    ["a usage limit", { code: 1 }, JSON.stringify({ is_error: true, result: "limit reached" })],
  ])("falls back to the template on %s", async (_name, error, stdout) => {
    finish(error, stdout);
    await expect(askPlan()).resolves.toBe(TEMPLATE);
  });
});

describe("campaignAiSettings", () => {
  const workspace = { ...settings, aiReplyInstructions: "Friendly" };
  it("needs both switches on", () => {
    const enabled = (ws: boolean, own: boolean) =>
      campaignAiSettings(
        { ...workspace, aiRepliesEnabled: ws },
        { aiRepliesEnabled: own, aiReplyInstructions: "" }
      ).aiRepliesEnabled;
    expect([enabled(true, true), enabled(true, false), enabled(false, true)]).toEqual([true, false, false]);
  });

  it("adds the campaign's instructions to the workspace's", () => {
    const merged = (aiReplyInstructions: string) =>
      campaignAiSettings(workspace, { aiRepliesEnabled: true, aiReplyInstructions }).aiReplyInstructions;
    expect(merged(" ")).toBe("Friendly");
    expect(merged("It is vegan")).toMatch(/^Friendly[^]*It is vegan$/);
  });
});

describe("isSafeReply", () => {
  const url = "Get it at https://shop.example/a.";
  it.each([
    [TEMPLATE, "Hi {username}: {link}!", true],
    [TEMPLATE, "Hi {username}!", false],
    [TEMPLATE, "Hi {username}: {link} {link}", false],
    [TEMPLATE, "Hi {username}: {link} https://evil.example", false],
    [TEMPLATE, "Hi {username}: {link} ask @someone", false],
    [TEMPLATE, "", false],
    [url, "Sure, grab it: https://shop.example/a", true],
    [url, "Sure, grab it: https://shop.example/b", false],
    ["Thanks!", "Thanks, glad it helped!", true],
    ["Thanks!", "a".repeat(601), false],
  ])("%j -> %j is %s", (template, reply, safe) => {
    expect(isSafeReply(template, reply)).toBe(safe);
  });
});
