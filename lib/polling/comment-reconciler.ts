/**
 * Comment reconciliation (polling safety net).
 *
 * Instagram webhooks are best-effort and never fire for a large class of
 * comments (collapsed "load more" comments, non-follower / low-signal accounts,
 * anything Instagram filters). Those comments are otherwise invisible: never
 * replied to, never DM'd.
 *
 * This sweep is deliberately narrow. For each active campaign it looks only at
 * that campaign's post, only at recent comments, and acts on a comment ONLY when
 * both are true:
 *   1. the comment matches the campaign keyword, and
 *   2. the account owner has not already replied to it, unless the owner asked
 *      for a follow-up on answered comments (one each, see queueFollowUps).
 * The reply check reads the comment's actual replies on Instagram, so a comment
 * you (or the tool) already answered is skipped — the poll never re-touches
 * handled comments. Each sweep is capped so it can never flood the comment API
 * (which Instagram rate-limits aggressively, error 368).
 *
 * It runs on an interval in the worker process because Vercel's free crons only
 * fire once a day. Matching and sending reuse the worker's processComment, so
 * rate limiting and logging behave exactly as for webhook-delivered comments.
 *
 * Known limitation, handled not fixed: comments removed by Instagram's Hidden
 * Words / spam filter may not be returned by the Graph API at all. Disable that
 * filter on the account to widen results.
 */

import { ANSWERED_COMMENT_JOB_NAME } from "@/lib/queue/answered-comment";
import {
  hasDm,
  isPastPrivateReplyWindow,
  lookbackMs,
  publicReplyPool,
  MAX_COMMENT_SEND_ATTEMPTS,
} from "@/lib/queue/comment-delivery";
import { hasLegacyUnconfirmedDelivery } from "@/lib/instagram/delivery-errors";
import { prisma } from "@/lib/db/client";
import { getDMQueue } from "@/lib/queue/client";
import {
  getRecentMediaComments,
  getUserMedia,
  MetaApiError,
  type InstagramComment,
} from "@/lib/instagram/provider";
import {
  createInstagramContext,
  type InstagramContext,
} from "@/lib/instagram/provider";
import { matchKeywords } from "@/lib/utils/keyword-matcher";

// Hard cap on how many new comments a single campaign can enqueue per sweep, so
// a viral post drains gradually instead of bursting into the comment API.
const MAX_NEW_PER_SWEEP = Number(process.env.COMMENT_POLL_MAX_PER_SWEEP ?? 30);
// Newest comments read per post on each sweep. Raise it to reach further back on
// a busy post; every sweep reads them all again.
export const MAX_COMMENTS_PER_POST = Number(process.env.COMMENT_POLL_MAX_COMMENTS ?? 800);
// For "any post" campaigns, how many recent posts to scan.
const RECENT_MEDIA_LIMIT = 10;

interface SweepStat {
  campaign: string;
  keywords: string;
  matched: number;
  alreadyReplied: number;
  enqueued: number;
  followUps: number;
  errors: string[];
}

function errMessage(error: unknown): string {
  if (error instanceof MetaApiError)
    return `Meta ${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

function isExpired(comment: InstagramComment): boolean {
  return isPastPrivateReplyWindow(Date.parse(comment.timestamp));
}

/** Whether someone else's comment has the words the campaign looks for. */
export function matchesCampaign(
  comment: InstagramComment,
  campaign: { matchAnyWord: boolean; keywords: string[]; wholeWordMatch: boolean },
  ownerId: string
): boolean {
  const authorId = comment.from?.id;
  if (!authorId || authorId === ownerId) return false;
  return (
    campaign.matchAnyWord ||
    matchKeywords(comment.text ?? "", campaign.keywords, campaign.wholeWordMatch).matched
  );
}

export function hasOwnerReply(comment: InstagramComment, ownerId: string): boolean {
  return (comment.replies?.data ?? []).some((r) => r.from?.id === ownerId);
}

/** Whether the owner replied before a moment. An undated reply does not count. */
export function wasAnsweredBefore(
  comment: InstagramComment,
  ownerId: string,
  before: Date
): boolean {
  return (comment.replies?.data ?? []).some(
    (r) => r.from?.id === ownerId && Date.parse(r.timestamp ?? "") < before.getTime()
  );
}

/** One reconciliation pass across every active campaign. */
export async function reconcileComments(): Promise<void> {
  const automations = await prisma.automation.findMany({
    where: { isActive: true },
    select: {
      id: true,
      name: true,
      postId: true,
      matchAnyPost: true,
      matchAnyWord: true,
      keywords: true,
      wholeWordMatch: true,
      dmMessage: true,
      publicReplyEnabled: true,
      publicReplyMessage: true,
      publicReplyMessages: true,
      lookbackDays: true,
      oldCommentReply: true,
      answeredReply: true,
      answeredReplySince: true,
      workspaceId: true,
      instagramAccount: {
        select: {
          id: true,
          instagramId: true,
          username: true,
          accessToken: true,
          provider: true,
          metaLogin: true,
          workspaceId: true,
          zernioAccountId: true,
        },
      },
    },
  });

  const tokenCache = new Map<string, InstagramContext | null>();

  for (const automation of automations) {
    const stat = await sweepCampaign({
      automation: automation,
      sinceMs: Date.now() - lookbackMs(automation.lookbackDays),
      tokenCache: tokenCache,
    }).catch(
      (error): SweepStat => ({
        campaign: automation.name,
        keywords: automation.keywords.join(","),
        matched: 0,
        alreadyReplied: 0,
        enqueued: 0,
        followUps: 0,
        errors: [errMessage(error)],
      })
    );
    await recordSweep(automation.workspaceId, stat);
  }
}

async function sweepCampaign({
  automation,
  sinceMs,
  tokenCache,
}: {
  automation: {
    id: string;
    name: string;
    postId: string | null;
    matchAnyPost: boolean;
    matchAnyWord: boolean;
    keywords: string[];
    wholeWordMatch: boolean;
    dmMessage: string;
    publicReplyEnabled: boolean;
    publicReplyMessage: string | null;
    publicReplyMessages: string[];
    lookbackDays: number | null;
    oldCommentReply: string;
    answeredReply: string;
    answeredReplySince: Date | null;
    instagramAccount: {
      id: string;
      instagramId: string;
      username: string;
      accessToken: string;
      provider: "META" | "ZERNIO";
      metaLogin: "INSTAGRAM" | "UNIFIED";
      workspaceId: string;
      zernioAccountId: string | null;
    };
  };
  sinceMs: number;
  tokenCache: Map<string, InstagramContext | null>;
}): Promise<SweepStat> {
  const account = automation.instagramAccount;
  const stat: SweepStat = {
    campaign: automation.name,
    keywords: automation.matchAnyWord
      ? "(any word)"
      : automation.keywords.join(","),
    matched: 0,
    alreadyReplied: 0,
    enqueued: 0,
    followUps: 0,
    errors: [],
  };

  // Decrypt the account token once per sweep.
  let accessToken = tokenCache.get(account.id);
  if (accessToken === undefined) {
    try {
      accessToken = await createInstagramContext(account);
    } catch {
      accessToken = null;
    }
    tokenCache.set(account.id, accessToken);
  }
  if (!accessToken) {
    stat.errors.push("Failed to decrypt access token");
    return stat;
  }

  // Which media this campaign covers: its own post, or the recent feed if it
  // matches any post.
  const mediaIds: string[] = [];
  if (automation.postId) {
    mediaIds.push(automation.postId);
    mediaIds.push(...(await adMediaFor(automation.postId)));
  } else if (automation.matchAnyPost) {
    try {
      const media = await getUserMedia({
        context: accessToken,
        limit: RECENT_MEDIA_LIMIT,
      });
      mediaIds.push(...media.map((m) => m.id));
    } catch (error) {
      stat.errors.push(`Media list: ${errMessage(error)}`);
    }
  }
  if (mediaIds.length === 0) return stat;

  const queue = getDMQueue();
  const isPublicOnly = (c: InstagramComment) => isExpired(c) || !hasDm(automation);

  for (const mediaId of mediaIds) {
    let comments: InstagramComment[];
    try {
      comments = await getRecentMediaComments({
        context: accessToken,
        mediaId: mediaId,
        sinceMs: sinceMs,
        max: MAX_COMMENTS_PER_POST,
      });
    } catch (error) {
      stat.errors.push(`Comments ${mediaId}: ${errMessage(error)}`);
      continue;
    }

    // Keep only comments that (a) aren't the account's own, (b) match the
    // keyword, and (c) have no reply from the account owner yet.
    const needsAction = comments.filter((c) => {
      // No DM to send (too old, or the campaign has none) and no public reply
      // to post: nothing to send.
      if (isPublicOnly(c) && publicReplyPool(automation, isExpired(c)).length === 0) return false;
      if (!matchesCampaign(c, automation, account.instagramId)) return false;
      stat.matched += 1;

      if (hasOwnerReply(c, account.instagramId)) {
        stat.alreadyReplied += 1;
        return false;
      }
      return true;
    });
    // Second guard against races: skip comments this campaign has already fully
    // handled. "Fully handled" depends on the campaign: if it posts a public
    // reply, the completion signal is publicReplySentAt (a DM alone is not
    // enough — the reply still has to land); otherwise a SENT DM is enough. This
    // is what lets a comment whose DM sent but whose public reply failed come
    // back and retry the reply.
    const logs = needsAction.length === 0 ? [] : await prisma.dmLog.findMany({
      where: {
        automationId: automation.id,
        commentId: { in: needsAction.map((c) => c.id) },
      },
      select: {
        commentId: true, status: true, attempts: true, errorMessage: true,
        dmDeliveryUnconfirmed: true, publicReplySentAt: true,
        publicReplyDeliveryUnconfirmed: true,
      },
    });
    const expiredIds = new Set(needsAction.filter(isExpired).map((c) => c.id));
    const publicOnlyIds = new Set(needsAction.filter(isPublicOnly).map((c) => c.id));
    const handledSet = new Set(logs.filter((log) => {
      const expired = expiredIds.has(log.commentId);
      const publicOnly = publicOnlyIds.has(log.commentId);
      const dmStopped = publicOnly || log.status === "SENT" || log.status === "SKIPPED_PLAN_LIMIT" ||
        log.dmDeliveryUnconfirmed || log.attempts >= MAX_COMMENT_SEND_ATTEMPTS ||
        (log.status === "FAILED" && hasLegacyUnconfirmedDelivery(log.errorMessage));
      // Someone who got the DM in time must not get the older-comment reply too.
      const missedDm = expired && log.status !== "SENT" && !log.dmDeliveryUnconfirmed;
      const replyStopped = publicReplyPool(automation, missedDm).length === 0 ||
        log.publicReplySentAt || log.publicReplyDeliveryUnconfirmed ||
        (publicOnly && log.attempts >= MAX_COMMENT_SEND_ATTEMPTS);
      return dmStopped && replyStopped;
    }).map((log) => log.commentId));

    // Oldest first, so whoever commented earliest gets answered first, capped.
    const fresh = needsAction
      .filter((c) => !handledSet.has(c.id))
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
      .slice(0, MAX_NEW_PER_SWEEP);

    for (const c of fresh) {
      // No deterministic jobId here: a retained completed/failed job from an
      // earlier sweep would otherwise be treated as a duplicate and silently
      // drop this add, so the comment would never be retried. Dedup is handled
      // above and by the worker's atomic, durable per-leg claims. Send attempts
      // are counted in DmLog across jobs, so a sweep cannot reset the budget.
      await queue.add("process-comment", {
        instagramAccountId: account.instagramId,
        accountConnectionId: account.id,
        commentId: c.id,
        commentText: c.text ?? "",
        commenterId: c.from!.id,
        commenterName: c.from?.username,
        commentedAt: Date.parse(c.timestamp) || undefined,
        mediaId,
        // When the sweep is looking at an ad, the campaign is bound to the post
        // the ad was made from: without this the worker matches nothing and
        // drops the comment, so the sweep would enqueue it again every five
        // minutes and never deliver it.
        originalMediaId:
          automation.postId && mediaId !== automation.postId
            ? automation.postId
            : undefined,
        source: "POLLING",
      });
      stat.enqueued += 1;
    }

    // Unanswered comments come first; follow-ups share what is left of the cap.
    stat.followUps += await queueFollowUps({
      automation,
      comments,
      mediaId,
      max: MAX_NEW_PER_SWEEP - fresh.length,
    });
  }

  return stat;
}

/**
 * Queue one more public reply for matching comments that were answered before
 * the owner asked for a follow-up, by hand or by a campaign. Comments answered
 * later are left alone, so nobody gets a reply and a follow-up back to back.
 */
async function queueFollowUps({
  automation,
  comments,
  mediaId,
  max,
}: {
  automation: Parameters<typeof sweepCampaign>[0]["automation"];
  comments: InstagramComment[];
  mediaId: string;
  max: number;
}): Promise<number> {
  const { answeredReplySince: round, instagramAccount: account } = automation;
  if (!round || !automation.answeredReply || max <= 0) return 0;

  const answered = comments.filter(
    (c) =>
      matchesCampaign(c, automation, account.instagramId) &&
      wasAnsweredBefore(c, account.instagramId, round)
  );
  if (answered.length === 0) return 0;

  const rows = await prisma.commentFollowUp.findMany({
    where: { automationId: automation.id, round, commentId: { in: answered.map((c) => c.id) } },
    select: { commentId: true, sentAt: true, unconfirmed: true, attempts: true },
  });
  const done = new Set(
    rows
      .filter((r) => r.sentAt || r.unconfirmed || r.attempts >= MAX_COMMENT_SEND_ATTEMPTS)
      .map((r) => r.commentId)
  );
  const due = answered
    .filter((c) => !done.has(c.id))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    .slice(0, max);

  for (const c of due) {
    // No jobId, as above: the row the worker claims is what prevents repeats.
    await getDMQueue().add(ANSWERED_COMMENT_JOB_NAME, {
      instagramAccountId: account.instagramId,
      accountConnectionId: account.id,
      automationId: automation.id,
      commentId: c.id,
      commentText: c.text ?? "",
      commenterName: c.from?.username,
      mediaId,
      round: round.getTime(),
    });
  }
  return due.length;
}

/**
 * Ad copies of a post, as seen in webhooks already received.
 *
 * Boosting a post gives it a second media id: comments left on the ad arrive
 * with the ad's `media.id` and the post's id in `original_media_id`. The sweep
 * would otherwise only ever look at the post itself, so a comment Meta fails to
 * deliver on the ad is lost for good — exactly the case this safety net exists
 * for, and the one where volume is highest.
 *
 * The ad ids are recovered from the webhooks themselves rather than from the
 * ads API, which would need ads_management on top of the permissions the app
 * already asks for. The trade-off: an ad becomes visible to the sweep only once
 * a single comment on it has arrived. That is enough for the failure being
 * covered here, where some webhooks arrive and others do not.
 */
export async function adMediaFor(postId: string): Promise<string[]> {
  try {
    const rows = await prisma.$queryRaw<{ mediaId: string | null }[]>`
      SELECT DISTINCT change->'value'->'media'->>'id' AS "mediaId"
      FROM "WebhookEvent" w,
           jsonb_array_elements(w.payload::jsonb->'entry') entry,
           jsonb_array_elements(entry->'changes') change
      WHERE change->>'field' = 'comments'
        AND change->'value'->'media'->>'original_media_id' = ${postId}
        AND w."createdAt" > now() - interval '90 days'
    `;
    return rows
      .map((r) => r.mediaId)
      .filter((id): id is string => Boolean(id) && id !== postId);
  } catch {
    // A failure here must not stop the sweep: the post itself is still checked.
    return [];
  }
}

async function recordSweep(
  workspaceId: string,
  stat: SweepStat
): Promise<void> {
  // Only log when something happened or something went wrong.
  if (stat.enqueued === 0 && stat.followUps === 0 && stat.errors.length === 0) return;

  await prisma.operationalEvent
    .create({
      data: {
        workspaceId,
        source: "SYSTEM",
        level: stat.errors.length > 0 ? "WARNING" : "INFO",
        message: `Comment sweep "${stat.campaign}" [${stat.keywords}]: ${stat.enqueued} enqueued, ${stat.matched} matched, ${stat.alreadyReplied} already replied, ${stat.followUps} follow-ups`,
        payload: { ...stat },
      },
    })
    .catch(() => {});
}
