import * as meta from "@/lib/meta/client";
import { zernioInstagramId } from "@/lib/zernio/account-id";
import { zernioRequest } from "@/lib/zernio/client";
import type { InstagramContext, ZernioContext } from "./context";

type Comment = {
  id: string;
  message: string;
  createdTime: string;
  from?: { id: string; username?: string };
  replies?: Comment[];
};

export async function getRecentMediaComments({
  context,
  mediaId,
  sinceMs,
  max = 800,
}: {
  context: InstagramContext;
  mediaId: string;
  sinceMs: number;
  max?: number;
}): Promise<meta.InstagramComment[]> {
  if (context.provider === "META")
    return meta.getRecentMediaComments(
      context,
      mediaId,
      sinceMs,
      max
    );
  const results: meta.InstagramComment[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({
      accountId: context.accountId,
      limit: "100",
      ...(cursor ? { cursor } : {}),
    });
    const page = await zernioRequest<{
      comments: Comment[];
      pagination?: { hasMore: boolean; cursor?: string };
    }>({
      apiKey: context.apiKey,
      path: `/inbox/comments/${encodeURIComponent(mediaId)}?${query}`,
    });
    results.push(
      ...page.comments.map((c) => ({
        id: c.id,
        text: c.message,
        timestamp: c.createdTime,
        from: c.from,
        replies: { data: c.replies?.map((r) => ({ id: r.id, from: r.from, timestamp: r.createdTime })) },
      }))
    );
    cursor = page.pagination?.hasMore ? page.pagination.cursor : undefined;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (results.length < max);
  return results
    .filter((c) => !c.timestamp || Date.parse(c.timestamp) >= sinceMs)
    .slice(0, max);
}

// Zernio rejects a larger page with a 400 instead of clamping it.
const ZERNIO_POSTS_PAGE_SIZE = 100;

async function getZernioPostsPage({
  context,
  limit,
  cursor,
}: {
  context: ZernioContext;
  limit: number;
  cursor?: string;
}): Promise<{ media: meta.InstagramMedia[]; nextCursor?: string }> {
  const query = new URLSearchParams({
    limit: String(Math.min(limit, ZERNIO_POSTS_PAGE_SIZE)),
    ...(cursor ? { cursor } : {}),
  });
  const result = await zernioRequest<{
    posts: {
      id: string;
      message: string;
      createdTime: string;
      picture?: string;
      permalink?: string;
      mediaType: string;
      likeCount?: number;
      commentCount?: number;
    }[];
    pagination?: { hasMore: boolean; nextCursor?: string | null };
  }>({
    apiKey: context.apiKey,
    path: `/accounts/${encodeURIComponent(context.accountId)}/posts?${query}`,
  });
  const media = result.posts.map((p) => ({
    id: p.id,
    caption: p.message,
    timestamp: p.createdTime,
    thumbnail_url: p.picture,
    permalink: p.permalink,
    media_type:
      p.mediaType === "video"
        ? "VIDEO"
        : p.mediaType === "carousel"
          ? "CAROUSEL_ALBUM"
          : "IMAGE",
    media_product_type:
      p.permalink &&
      /^https:\/\/(?:www\.)?instagram\.com\/reel\//.test(p.permalink)
        ? "REELS"
        : undefined,
    like_count: p.likeCount,
    comments_count: p.commentCount,
  }));
  return {
    media,
    nextCursor: result.pagination?.hasMore
      ? (result.pagination.nextCursor ?? undefined)
      : undefined,
  };
}

export async function getUserMedia({
  context,
  limit = 25,
}: {
  context: InstagramContext;
  limit?: number;
}): Promise<meta.InstagramMedia[]> {
  if (context.provider === "META")
    return meta.getUserMedia(context, limit, context.instagramId);
  const { media } = await getZernioPostsPage({ context, limit });
  return media.slice(0, limit);
}

export async function getAllUserMedia({
  context,
  max = 500,
}: {
  context: InstagramContext;
  max?: number;
}): Promise<meta.InstagramMedia[]> {
  if (context.provider === "META")
    return meta.getAllUserMedia(context, max, context.instagramId);
  // Keyed by id: a post published between two pages shifts the listing, which
  // can repeat a post.
  const results = new Map<string, meta.InstagramMedia>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await getZernioPostsPage({
      context,
      limit: max - results.size,
      cursor,
    });
    for (const post of page.media) results.set(post.id, post);
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (results.size < max);
  return [...results.values()].slice(0, max);
}

export async function getUserInfo({
  context,
}: {
  context: InstagramContext;
}): Promise<meta.InstagramUser> {
  if (context.provider === "META")
    return meta.getUserInfo(context, context.instagramId);
  const result = await zernioRequest<{
    accounts: {
      _id: string;
      platformUserId: string;
      username: string;
      displayName?: string;
      profilePicture?: string;
      followersCount?: number | null;
      metadata?: { instagramScopedId?: string } | null;
    }[];
  }>({ apiKey: context.apiKey, path: "/accounts?platform=instagram" });
  const account = result.accounts.find((a) => a._id === context.accountId);
  if (!account)
    throw new Error("Connected Instagram account is unavailable in Zernio");
  return {
    id: account.platformUserId,
    user_id: zernioInstagramId(account),
    username: account.username,
    name: account.displayName,
    profile_picture_url: account.profilePicture,
    ...(typeof account.followersCount === "number"
      ? { followers_count: account.followersCount }
      : {}),
  };
}
