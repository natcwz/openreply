import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, readComments, findLogs, findCampaign, countFollowUps } = vi.hoisted(() => ({
  state: { role: "OWNER" as string | null, account: true },
  readComments: vi.fn(),
  findLogs: vi.fn(),
  findCampaign: vi.fn(),
  countFollowUps: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({
  prisma: {
    dmLog: { findMany: findLogs },
    automation: { findFirst: findCampaign },
    commentFollowUp: { count: countFollowUps },
  },
}));
vi.mock("@/lib/queue/client", () => ({ getDMQueue: vi.fn() }));
vi.mock("@/lib/instagram-accounts", () => ({
  getWorkspaceInstagramAccount: async (workspaceId: string) =>
    state.account && workspaceId === "ours" ? { id: "acct", instagramId: "owner" } : null,
}));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => ({}),
  getRecentMediaComments: readComments,
  getUserMedia: vi.fn(),
  MetaApiError: class extends Error {},
}));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: async () => state.role && { workspaceId: "ours", role: state.role },
  canManageWorkspace: (role: string) => role !== "MEMBER",
}));

import { POST } from "@/app/api/instagram/existing-comments/route";

const DAY = 24 * 60 * 60 * 1000;
const comment = (id: string, text: string, days: number, extra = {}) => ({
  id, text, from: { id: `user_${id}`, username: id },
  timestamp: new Date(Date.now() - days * DAY).toISOString(), ...extra,
});
const search = {
  instagramAccountId: "acct", postId: "post", matchAnyWord: false,
  keywords: ["recipe"], wholeWordMatch: true, lookbackDays: 90,
};
const send = (body: unknown) =>
  POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }));

describe("existing comments route", () => {
  beforeEach(() => {
    state.role = "OWNER";
    state.account = true;
    findLogs.mockReset().mockResolvedValue([]);
    findCampaign.mockReset().mockResolvedValue(null);
    countFollowUps.mockReset().mockResolvedValue(0);
    readComments.mockReset().mockResolvedValue([
      comment("new", "recipe please", 1),
      comment("old", "recipe?", 40),
      comment("off-topic", "nice", 40),
      comment("mine", "recipe", 2, { from: { id: "owner" } }),
      comment("replied", "recipe", 3, { replies: { data: [{ from: { id: "owner" } }] } }),
    ]);
  });

  it("counts only unanswered matching comments, oldest first", async () => {
    const { data } = await (await send(search)).json();
    expect(data).toMatchObject({ recent: 1, old: 1, truncatedAt: null });
    expect(data.samples.map((s: { id: string }) => s.id)).toEqual(["old", "new"]);
    expect(data.samples[0].tooOldForDm).toBe(true);
    const ageDays = (Date.now() - readComments.mock.calls[0][0].sinceMs) / DAY;
    expect(ageDays).toBeCloseTo(90, 1);
  });

  it("leaves out comments the campaign has answered", async () => {
    findLogs.mockResolvedValue([{ commentId: "new" }]);
    const { data } = await (await send({ ...search, automationId: "campaign" })).json();
    expect(data).toMatchObject({ recent: 0, old: 1 });
    expect(findLogs.mock.calls[0][0].where).toMatchObject({ automationId: "campaign", workspaceId: "ours" });
  });

  it("counts answered comments and how many got the current follow-up", async () => {
    const round = new Date();
    findCampaign.mockResolvedValue({ answeredReplySince: round });
    countFollowUps.mockResolvedValue(1);
    const { data } = await (await send({ ...search, automationId: "campaign" })).json();
    expect(data).toMatchObject({ answered: 1, followedUp: 1 });
    expect(data.answeredSamples.map((s: { id: string }) => s.id)).toEqual(["replied"]);
    expect(countFollowUps.mock.calls[0][0].where).toMatchObject({ round, commentId: { in: ["replied"] } });
    expect(findCampaign.mock.calls[0][0].where).toEqual({ id: "campaign", workspaceId: "ours" });
  });

  it.each([[null, 401], ["MEMBER", 403]])("refuses role %s", async (role, status) => {
    state.role = role;
    expect((await send(search)).status).toBe(status);
    expect(readComments).not.toHaveBeenCalled();
  });

  it("refuses bad input and accounts outside the workspace", async () => {
    expect((await send({ ...search, lookbackDays: 0 })).status).toBe(400);
    state.account = false;
    expect((await send(search)).status).toBe(404);
  });

  it("reports an Instagram failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    readComments.mockRejectedValue(new Error("expired"));
    expect((await send(search)).status).toBe(502);
  });
});
