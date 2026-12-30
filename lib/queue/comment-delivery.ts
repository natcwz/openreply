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

/**
 * The public replies to choose from for a comment; empty means post none.
 * `missedDm`: the comment is too old for a DM and never got one.
 */
export function publicReplyPool(
  campaign: Pick<
    Automation,
    | "lookbackDays"
    | "oldCommentReply"
    | "publicReplyEnabled"
    | "publicReplyMessages"
    | "publicReplyMessage"
  >,
  missedDm: boolean
): string[] {
  if (missedDm && campaign.lookbackDays && campaign.oldCommentReply)
    return [campaign.oldCommentReply];
  if (!campaign.publicReplyEnabled) return [];
  if (campaign.publicReplyMessages.length > 0) return campaign.publicReplyMessages;
  return campaign.publicReplyMessage ? [campaign.publicReplyMessage] : [];
}
