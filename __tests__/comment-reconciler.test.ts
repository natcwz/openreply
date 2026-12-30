/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readComments } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  reconcileComments,
} from "../lib/polling/comment-reconciler";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("returns the ad media ids seen for the post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ mediaId: AD }]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("never returns the post itself, so it is not swept twice", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: AD },
      { mediaId: POST },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("drops rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: null },
      { mediaId: AD },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("returns nothing when the post was never boosted", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });

  it("swallows a query failure, leaving the post itself still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });
});

const DAY = 24 * 60 * 60 * 1000;

describe("comments past the 7-day DM window", () => {
  const campaign = (publicReplyEnabled: boolean, overrides = {}) => ({
    id: "campaign",
    name: "Campaign",
    workspaceId: "workspace",
    postId: POST,
    matchAnyWord: true,
    keywords: [],
    publicReplyEnabled,
    publicReplyMessages: ["Thanks!"],
    lookbackDays: null,
    oldCommentReply: "",
    instagramAccount: { id: "connection", instagramId: "owner", provider: "META" },
    ...overrides,
  });
  const postedAt = new Date(Date.now() - 8 * DAY).toISOString();

  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    readComments.mockResolvedValue([
      { id: "old", text: "hi", from: { id: "reader" }, timestamp: postedAt },
    ]);
  });

  it("queues them with their age when there is a public reply", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign(true)]);
    await reconcileComments();
    expect(queueAdd.mock.calls[0][1]).toMatchObject({
      commentId: "old",
      commentedAt: Date.parse(postedAt),
    });
  });

  it("ignores them when there is no public reply", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign(false)]);
    await reconcileComments();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("uses the campaign's own look back and older-comment reply", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign(false, { lookbackDays: 90, oldCommentReply: "Comment again" }),
    ]);
    await reconcileComments();
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect((Date.now() - readComments.mock.calls.at(-1)![0].sinceMs) / DAY).toBeCloseTo(90, 1);
  });

  it.each([{ status: "SENT" }, { status: "FAILED", dmDeliveryUnconfirmed: true }])(
    "does not send the older-comment reply to someone who got the DM in time: %j",
    async (log) => {
      mockPrisma.automation.findMany.mockResolvedValue([
        campaign(false, { lookbackDays: 90, oldCommentReply: "Comment again" }),
      ]);
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", attempts: 1, publicReplySentAt: null, ...log },
      ]);
      await reconcileComments();
      expect(queueAdd).not.toHaveBeenCalled();
    }
  );

  it.each([
    [{ attempts: 0, publicReplySentAt: new Date() }, 0],
    [{ attempts: 2, publicReplySentAt: null }, 1],
    [{ attempts: 3, publicReplySentAt: null }, 0],
  ])("stops once replied or refused three times: %j", async (log, queued) => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign(true)]);
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "old", status: "SKIPPED_TOO_OLD", ...log },
    ]);
    await reconcileComments();
    expect(queueAdd).toHaveBeenCalledTimes(queued);
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        publicReplyMessages: ["Thanks!"],
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, dmDeliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, dmDeliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );
});
