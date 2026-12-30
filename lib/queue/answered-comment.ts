import type { Job } from "bullmq";
import { campaignAiSettings, personalizeReply } from "@/lib/ai/personalize-reply";
import { prisma } from "@/lib/db/client";
import { isConfirmedSendRejection } from "@/lib/instagram/delivery-errors";
import {
  createInstagramContext,
  hasInstagramCredentials,
  RateLimitError,
  sendCommentReply,
  TokenExpiredError,
} from "@/lib/instagram/provider";
import { TRACKED_LINK_ORDER } from "@/lib/tracking/link-order";
import { renderMessageWithTracking } from "@/lib/tracking/message";
import type { ProcessAnsweredCommentJob } from "./client";
import { MAX_COMMENT_SEND_ATTEMPTS } from "./comment-delivery";

export const ANSWERED_COMMENT_JOB_NAME = "process-answered-comment";

/**
 * Post one more public reply under a comment that was already answered. Each
 * comment gets at most one per round; a round starts when the owner asks for a
 * follow-up. Its row is claimed before sending, so an uncertain send is never
 * repeated.
 */
export async function processAnsweredComment(
  job: Job<ProcessAnsweredCommentJob>
): Promise<void> {
  const { automationId, commentId, commentText, commenterName, mediaId } = job.data;
  const round = new Date(job.data.round);

  const automation = await prisma.automation.findFirst({
    // Turned off, paused or restarted since this was queued: nothing to send.
    where: { id: automationId, isActive: true, answeredReplySince: round },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: TRACKED_LINK_ORDER,
      },
    },
  });
  if (!automation?.answeredReply || !hasInstagramCredentials(automation.instagramAccount)) return;

  const key = { automationId, commentId, round };
  const row = await prisma.commentFollowUp.upsert({
    where: { automationId_commentId_round: key },
    create: key,
    update: {},
  });
  if (row.sentAt || row.unconfirmed || row.attempts >= MAX_COMMENT_SEND_ATTEMPTS) return;

  const context = await createInstagramContext(
    automation.instagramAccount,
    `${job.id}:${automationId}`
  );
  // Written before the claim, so a crash meanwhile does not use the comment up.
  const template = await personalizeReply({
    settings: campaignAiSettings(automation.workspace, automation),
    template: automation.answeredReply,
    commentText,
    channel: "public",
  });

  const claim = await prisma.commentFollowUp.updateMany({
    where: { ...key, sentAt: null, unconfirmed: false, attempts: { lt: MAX_COMMENT_SEND_ATTEMPTS } },
    data: { unconfirmed: true },
  });
  if (claim.count !== 1) return;

  try {
    await sendCommentReply({
      context,
      commentId,
      message: renderMessageWithTracking({
        message: template,
        commenterName,
        trackedLinks: automation.trackedLinks,
      }),
      postId: mediaId,
    });
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error";
    console.error("[DM Worker] Follow-up reply failed:", message);
    // Throttling and an expired token are not the comment's fault.
    const accountProblem = error instanceof RateLimitError || error instanceof TokenExpiredError;
    await prisma.commentFollowUp.updateMany({
      where: key,
      data: {
        errorMessage: message,
        unconfirmed: !isConfirmedSendRejection(error),
        ...(accountProblem ? {} : { attempts: { increment: 1 } }),
      },
    });
    await prisma.operationalEvent
      .create({
        data: {
          workspaceId: automation.workspaceId,
          source: "WORKER",
          level: "WARNING",
          message: `Follow-up reply in "${automation.name}" failed: ${message}`,
          payload: { automationId, commentId },
        },
      })
      .catch(() => {});
    return;
  }
  await prisma.commentFollowUp.updateMany({
    where: key,
    data: { sentAt: new Date(), unconfirmed: false, errorMessage: null },
  });
}
