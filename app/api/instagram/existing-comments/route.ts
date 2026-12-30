import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { createInstagramContext, getRecentMediaComments } from "@/lib/instagram/provider";
import {
  hasOwnerReply,
  matchesCampaign,
  MAX_COMMENTS_PER_POST,
} from "@/lib/polling/comment-reconciler";
import { isPastPrivateReplyWindow, lookbackMs } from "@/lib/queue/comment-delivery";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

const schema = z.object({
  instagramAccountId: z.string().min(1),
  // When editing a campaign: leave out the comments it has answered.
  automationId: z.string().min(1).optional(),
  postId: z.string().min(1),
  matchAnyWord: z.boolean(),
  keywords: z.array(z.string().min(1).max(50)).max(10),
  wholeWordMatch: z.boolean(),
  lookbackDays: z.number().int().min(1).max(3650),
});

const SAMPLE_COUNT = 5;

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

/** The unanswered comments a campaign would reply to. Reads only; sends nothing. */
export async function POST(request: Request) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!canManageWorkspace(context.role)) return fail("Forbidden", 403);
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Invalid input", 400);
  const { instagramAccountId, automationId, postId, lookbackDays, ...campaign } = parsed.data;

  const account = await getWorkspaceInstagramAccount(context.workspaceId, instagramAccountId);
  if (!account) return fail("Instagram account not found", 404);

  try {
    const comments = await getRecentMediaComments({
      context: await createInstagramContext(account),
      mediaId: postId,
      sinceMs: Date.now() - lookbackMs(lookbackDays),
      max: MAX_COMMENTS_PER_POST,
    });
    const answered = automationId
      ? await prisma.dmLog.findMany({
          where: {
            automationId,
            workspaceId: context.workspaceId,
            commentId: { in: comments.map((c) => c.id) },
            OR: [{ status: "SENT" }, { publicReplySentAt: { not: null } }],
          },
          select: { commentId: true },
        })
      : [];
    const answeredIds = new Set(answered.map((log) => log.commentId));
    // Oldest first, the order they are answered in.
    const waiting = comments
      .filter(
        (c) =>
          !answeredIds.has(c.id) &&
          matchesCampaign(c, campaign, account.instagramId) &&
          !hasOwnerReply(c, account.instagramId)
      )
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
      .map((c) => ({
        id: c.id,
        text: c.text ?? "",
        username: c.from?.username ?? null,
        tooOldForDm: isPastPrivateReplyWindow(Date.parse(c.timestamp)),
      }));
    return NextResponse.json({
      success: true,
      data: {
        recent: waiting.filter((c) => !c.tooOldForDm).length,
        old: waiting.filter((c) => c.tooOldForDm).length,
        // Only the newest comments up to the limit are ever read.
        truncatedAt: comments.length >= MAX_COMMENTS_PER_POST ? MAX_COMMENTS_PER_POST : null,
        samples: waiting.slice(0, SAMPLE_COUNT),
      },
    });
  } catch (error) {
    console.error(
      "[Existing Comments] Error:",
      error instanceof Error ? error.message : "Unknown error"
    );
    return fail("Could not load comments from Instagram", 502);
  }
}
