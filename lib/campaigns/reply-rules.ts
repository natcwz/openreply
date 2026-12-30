import type { StaticMessageKey } from "@/lib/i18n";

export type ReplySettings = {
  dmMessage: string;
  openingDmEnabled?: boolean;
  requireFollow?: boolean;
  followUpEnabled?: boolean;
  dmTriggerEnabled?: boolean;
  publicReplyEnabled?: boolean;
  publicReplyMessage?: string | null;
  publicReplyMessages?: string[];
  lookbackDays?: number | null;
  oldCommentReply?: string;
  /** Follow up on comments that were already answered. */
  followUpAnswered?: boolean;
  answeredReply?: string;
};

/**
 * What is missing from a campaign's replies, or null. A campaign that looks
 * back at existing comments may go without a DM; every other one needs it.
 */
export function replyProblem(campaign: ReplySettings): StaticMessageKey | null {
  const followsUp = Boolean(campaign.lookbackDays && campaign.followUpAnswered);
  if (followsUp && !campaign.answeredReply?.trim())
    return "Write the follow-up for comments you already answered.";
  if (campaign.dmMessage.trim()) return null;
  if (!campaign.lookbackDays) return "Add the DM with the link.";
  if (
    campaign.openingDmEnabled ||
    campaign.requireFollow ||
    campaign.followUpEnabled ||
    campaign.dmTriggerEnabled
  )
    return "Your DM options need a DM. Write one, or turn those options off.";
  const publicReply =
    campaign.publicReplyEnabled &&
    [campaign.publicReplyMessage, ...(campaign.publicReplyMessages ?? [])].some((m) => m?.trim());
  if (!publicReply && !campaign.oldCommentReply?.trim() && !followsUp)
    return "Write at least one reply: a public reply, a DM or a follow-up.";
  return null;
}
