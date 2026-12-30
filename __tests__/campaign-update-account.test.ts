import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockSyncCampaignLinks } = vi.hoisted(() => {
  const mockPrisma = {
    automation: {
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    instagramAccount: {
      findFirst: vi.fn(),
    },
    $transaction: vi.fn(),
  };
  return { mockPrisma, mockSyncCampaignLinks: vi.fn() };
});

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/auth", () => ({
  getCurrentWorkspaceId: vi.fn(),
}));

vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: () => true,
  getCurrentWorkspaceContext: vi.fn(async () => ({
    workspaceId: "workspace_123",
    role: "OWNER",
  })),
}));

vi.mock("@/lib/campaigns/links", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/campaigns/links")>()),
  syncCampaignLinks: mockSyncCampaignLinks,
}));

import { PATCH } from "../app/api/automations/route";

function patchRequest(body: unknown) {
  return new NextRequest("https://example.com/api/automations?id=automation_123", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.automation.findFirst.mockResolvedValue({
    id: "automation_123",
    workspaceId: "workspace_123",
    instagramAccountId: "account_old",
    dmMessage: "Here you go",
    answeredReplySince: null,
  });
  mockPrisma.automation.update.mockImplementation(async ({ data }) => ({
    id: "automation_123",
    ...data,
  }));
  mockPrisma.$transaction.mockImplementation(async (fn) => fn(mockPrisma));
});

describe("PATCH /api/automations", () => {
  it("moves the campaign to another account in the same workspace", async () => {
    mockPrisma.instagramAccount.findFirst.mockResolvedValue({ id: "account_new" });

    const response = await PATCH(patchRequest({ instagramAccountId: "account_new" }));

    expect(response.status).toBe(200);
    expect(mockPrisma.instagramAccount.findFirst).toHaveBeenCalledWith({
      where: { id: "account_new", workspaceId: "workspace_123" },
      select: { id: true },
    });
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "automation_123" },
      data: expect.objectContaining({ instagramAccountId: "account_new" }),
    });
  });

  it("rejects an account that belongs to another workspace", async () => {
    mockPrisma.instagramAccount.findFirst.mockResolvedValue(null);

    const response = await PATCH(patchRequest({ instagramAccountId: "account_foreign" }));

    expect(response.status).toBe(404);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("skips the account lookup when the account is unchanged", async () => {
    const response = await PATCH(patchRequest({ instagramAccountId: "account_old" }));

    expect(response.status).toBe(200);
    expect(mockPrisma.instagramAccount.findFirst).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/automations replies", () => {
  const ROUND = new Date("2026-12-01T00:00:00.000Z");
  const lookBack = {
    dmMessage: "", lookbackDays: 90, publicReplyEnabled: true, publicReplyMessages: ["Thanks!"],
  };
  const saved = () => mockPrisma.automation.update.mock.calls[0][0].data;
  const existing = (extra: object) =>
    mockPrisma.automation.findFirst.mockResolvedValue({
      id: "automation_123", workspaceId: "workspace_123", instagramAccountId: "account_old",
      dmMessage: "Here you go", answeredReplySince: null, ...extra,
    });

  it("lets a campaign that looks back go without a DM", async () => {
    expect((await PATCH(patchRequest(lookBack))).status).toBe(200);
    expect(saved().dmMessage).toBe("");
  });

  it.each([
    { ...lookBack, lookbackDays: null },
    { ...lookBack, openingDmEnabled: true },
    { ...lookBack, requireFollow: true },
    { ...lookBack, publicReplyEnabled: false },
    { followUpAnswered: true, lookbackDays: 90, answeredReply: " " },
  ])("refuses a campaign with a missing message: %j", async (body) => {
    expect((await PATCH(patchRequest(body))).status).toBe(400);
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  const followUp = { followUpAnswered: true, lookbackDays: 90, answeredReply: "How did it go?" };

  it("dates a new follow-up, and never passes the switches to the database", async () => {
    await PATCH(patchRequest(followUp));
    expect(saved().answeredReplySince).toBeInstanceOf(Date);
    expect(saved()).not.toHaveProperty("followUpAnswered");
    expect(saved()).not.toHaveProperty("restartFollowUp");
  });

  it("does not send it again on later saves unless asked", async () => {
    existing({ answeredReplySince: ROUND });
    await PATCH(patchRequest({ ...followUp, answeredReply: "Typo fixed" }));
    expect(saved()).not.toHaveProperty("answeredReplySince");
    mockPrisma.automation.update.mockClear();
    await PATCH(patchRequest({ ...followUp, restartFollowUp: true }));
    expect(saved().answeredReplySince.getTime()).toBeGreaterThan(ROUND.getTime());
  });

  it.each([{ followUpAnswered: false }, { lookbackDays: null }])("turns it off with %j", async (body) => {
    existing({ answeredReplySince: ROUND, lookbackDays: 90, answeredReply: "Hi" });
    await PATCH(patchRequest(body));
    expect(saved().answeredReplySince).toBeNull();
  });
});
