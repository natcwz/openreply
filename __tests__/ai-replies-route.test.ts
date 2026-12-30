import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, update, adaptReply, available } = vi.hoisted(() => ({
  state: { role: "OWNER" as string | null },
  update: vi.fn(),
  adaptReply: vi.fn(),
  available: { API: true, CLAUDE_PLAN: false },
}));
vi.mock("@/lib/db/client", () => ({ prisma: { workspace: { update } } }));
vi.mock("@/lib/ai/personalize-reply", async (original) => ({
  ...(await original<typeof import("@/lib/ai/personalize-reply")>()),
  adaptReply,
  aiProviderAvailability: () => available,
}));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: async () =>
    state.role && { workspaceId: "ours", role: state.role, workspace: { ...settings, aiRepliesEnabled: false } },
  canManageWorkspace: (role: string) => role !== "MEMBER",
}));

import { POST, PUT } from "@/app/api/ai-replies/route";

const settings = { aiRepliesEnabled: true, aiReplyProvider: "API", aiReplyInstructions: "Friendly" };
const sample = { settings, template: "Thanks!", comment: "love it", channel: "public" };
const send = (handler: typeof PUT, body: unknown) =>
  handler(new Request("http://localhost/api/ai-replies", { method: "POST", body: JSON.stringify(body) }));

describe("AI replies route", () => {
  beforeEach(() => {
    state.role = "OWNER";
    update.mockReset();
    adaptReply.mockReset().mockResolvedValue({ reply: "Thank you!", problem: null });
  });

  it.each([[null, 401], ["MEMBER", 403]])("refuses role %s", async (role, status) => {
    state.role = role;
    expect((await send(PUT, settings)).status).toBe(status);
    expect((await send(POST, sample)).status).toBe(status);
    expect(update).not.toHaveBeenCalled();
    expect(adaptReply).not.toHaveBeenCalled();
  });

  it("saves only the known fields, on the caller's own workspace", async () => {
    expect((await send(PUT, { ...settings, ownerId: "someone" })).status).toBe(200);
    expect(update).toHaveBeenCalledWith({ where: { id: "ours" }, data: settings });
  });

  it("refuses to turn on a connection that is not set up, but can always turn off", async () => {
    const plan = { ...settings, aiReplyProvider: "CLAUDE_PLAN" };
    expect((await send(PUT, plan)).status).toBe(400);
    expect((await send(POST, { ...sample, settings: plan })).status).toBe(400);
    expect((await send(PUT, { ...plan, aiRepliesEnabled: false })).status).toBe(200);
    expect(adaptReply).not.toHaveBeenCalled();
  });

  it("previews without saving, even while AI replies are off", async () => {
    const response = await send(POST, { ...sample, settings: { ...settings, aiRepliesEnabled: false } });
    expect((await response.json()).data.reply).toBe("Thank you!");
    expect(adaptReply.mock.calls[0][0].settings.aiRepliesEnabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });

  it("previews a campaign on the saved workspace settings", async () => {
    const campaign = { ...sample, settings: undefined };
    expect((await send(POST, { ...campaign, campaignInstructions: "It is vegan" })).status).toBe(200);
    expect(adaptReply.mock.calls[0][0].settings).toMatchObject({
      aiRepliesEnabled: true,
      aiReplyInstructions: expect.stringMatching(/^Friendly[^]*It is vegan$/),
    });
  });

  it("rejects malformed input", async () => {
    expect((await send(PUT, { ...settings, aiReplyInstructions: "a".repeat(1001) })).status).toBe(400);
    expect((await send(POST, { ...sample, comment: " " })).status).toBe(400);
  });
});
