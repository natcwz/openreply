import type { Automation } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";

export const MAX_COMMENT_SEND_ATTEMPTS = 3;

// Instagram accepts a private reply only within 7 days of the comment. A public
// reply has no such limit.
const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function isPastPrivateReplyWindow(commentedAt?: number): boolean {
  return Boolean(commentedAt) && Date.now() - commentedAt! > PRIVATE_REPLY_WINDOW_MS;
}

// A durable, atomic claim precedes the external side effect. If the process
// crashes or the final log write fails, an uncertain send must not be repeated.
export async function claimCommentDelivery(
  automationId: string,
  commentId: string,
  leg: "dm" | "public",
): Promise<boolean> {
  const result = await prisma.dmLog.updateMany({
    where: {
      automationId,
      commentId,
      ...(leg === "dm"
        ? {
            status: { not: "SENT" as const },
            dmDeliveryUnconfirmed: false,
            attempts: { lt: MAX_COMMENT_SEND_ATTEMPTS },
          }
        : { publicReplySentAt: null, publicReplyDeliveryUnconfirmed: false }),
    },
    data:
      leg === "dm"
        ? {
            dmDeliveryUnconfirmed: true,
            attempts: { increment: 1 },
            status: "PENDING",
            errorMessage: null,
          }
        : { publicReplyDeliveryUnconfirmed: true },
  });
  return result.count === 1;
}

/** How far back a campaign answers comments. */
export function lookbackMs(lookbackDays: number | null | undefined): number {
  const hours = lookbackDays
    ? lookbackDays * 24
    : Number(process.env.COMMENT_POLL_LOOKBACK_HOURS ?? 72);
  return hours * 60 * 60 * 1000;
}

/** Whether the campaign sends a DM at all; without one it only replies publicly. */
export function hasDm(campaign: Pick<Automation, "dmMessage">): boolean {
  return Boolean(campaign.dmMessage.trim());
}

/**
 * The public replies to choose from for a comment; empty means post none.
 * `missedDm`: the comment is too old for a DM and never got one.
 */
export function publicReplyPool(
  campaign: Pick<
    Automation,
    | "dmMessage"
    | "lookbackDays"
    | "oldCommentReply"
    | "publicReplyEnabled"
    | "publicReplyMessages"
    | "publicReplyMessage"
  >,
  missedDm: boolean
): string[] {
  const oldReply =
    campaign.lookbackDays && campaign.oldCommentReply ? [campaign.oldCommentReply] : [];
  if (missedDm && oldReply.length > 0) return oldReply;
  if (campaign.publicReplyEnabled) {
    if (campaign.publicReplyMessages.length > 0) return campaign.publicReplyMessages;
    if (campaign.publicReplyMessage) return [campaign.publicReplyMessage];
  }
  // With no DM either, the older-comment reply is all the campaign has to say.
  return hasDm(campaign) ? [] : oldReply;
}
