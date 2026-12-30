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
    commentFollowUp: { findMany: vi.fn() },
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
    dmMessage: "Here you go",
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

describe("campaigns without a DM, and follow-ups", () => {
  const ROUND = new Date(Date.now() - DAY);
  const at = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const reply = (days: number | null, from = "owner") => ({
    data: [{ id: "r", from: { id: from }, ...(days === null ? {} : { timestamp: at(days) }) }],
  });
  const comment = (id: string, days: number, replies?: object) => ({
    id, text: "hi", from: { id: `user_${id}`, username: id }, timestamp: at(days), replies,
  });
  const campaign = (overrides = {}) => ({
    id: "campaign", name: "Campaign", workspaceId: "workspace", postId: POST,
    matchAnyWord: true, keywords: [], dmMessage: "", publicReplyEnabled: false,
    publicReplyMessage: null, publicReplyMessages: [], lookbackDays: 90,
    oldCommentReply: "", answeredReply: "How did it go?", answeredReplySince: ROUND,
    instagramAccount: { id: "connection", instagramId: "owner", provider: "META" },
    ...overrides,
  });
  const queued = () => queueAdd.mock.calls.map(([name, data]) => [name, data.commentId]);

  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    mockPrisma.commentFollowUp.findMany.mockReset().mockResolvedValue([]);
  });

  it("follows up only on comments the owner answered before asking", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign()]);
    readComments.mockResolvedValue([
      comment("answered-later", 5, reply(0.5)),
      comment("undated", 5, reply(null)),
      comment("someone-else", 5, reply(4, "stranger")),
      comment("newer", 6, reply(5)),
      comment("older", 40, reply(39)),
      comment("unanswered", 6),
    ]);
    await reconcileComments();
    expect(queued()).toEqual([
      ["process-answered-comment", "older"],
      ["process-answered-comment", "newer"],
    ]);
    expect(queueAdd.mock.calls[0][1]).toMatchObject({ automationId: "campaign", round: ROUND.getTime() });
  });

  it.each([
    { sentAt: new Date(), unconfirmed: false, attempts: 0 },
    { sentAt: null, unconfirmed: true, attempts: 0 },
    { sentAt: null, unconfirmed: false, attempts: 3 },
  ])("does not follow up twice in a round: %j", async (row) => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign()]);
    mockPrisma.commentFollowUp.findMany.mockResolvedValue([{ commentId: "a", ...row }]);
    readComments.mockResolvedValue([comment("a", 6, reply(5))]);
    await reconcileComments();
    expect(queueAdd).not.toHaveBeenCalled();
    expect(mockPrisma.commentFollowUp.findMany.mock.calls[0][0].where.round).toBe(ROUND);
  });

  it("does nothing on answered comments when the follow-up is off", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign({ answeredReplySince: null })]);
    readComments.mockResolvedValue([comment("a", 6, reply(5))]);
    await reconcileComments();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("shares one cap, with unanswered comments first", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ publicReplyEnabled: true, publicReplyMessages: ["Thanks!"] }),
    ]);
    readComments.mockResolvedValue([
      ...Array.from({ length: 20 }, (_, i) => comment(`answered${i}`, 6, reply(5))),
      ...Array.from({ length: 20 }, (_, i) => comment(`waiting${i}`, 3)),
    ]);
    await reconcileComments();
    const names = queued().map(([name]) => name);
    expect(names).toHaveLength(30);
    expect(names.slice(0, 20).every((n) => n === "process-comment")).toBe(true);
    expect(names.slice(20).every((n) => n === "process-answered-comment")).toBe(true);
  });

  it("stops at a recent comment once its public reply is out, without waiting for a DM", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ answeredReplySince: null, publicReplyEnabled: true, publicReplyMessages: ["Thanks!"] }),
    ]);
    readComments.mockResolvedValue([comment("done", 1), comment("new", 1)]);
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "done", status: "SKIPPED_NO_DM", attempts: 0, publicReplySentAt: new Date() },
    ]);
    await reconcileComments();
    expect(queued()).toEqual([["process-comment", "new"]]);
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
        dmMessage: "Here you go",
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
