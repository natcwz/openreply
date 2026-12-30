import { NextResponse } from "next/server";
import { z } from "zod";
import { adaptReply, aiProviderAvailability, campaignAiSettings } from "@/lib/ai/personalize-reply";
import { prisma } from "@/lib/db/client";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const runtime = "nodejs";

const settingsSchema = z.object({
  aiRepliesEnabled: z.boolean(),
  aiReplyProvider: z.enum(["API", "CLAUDE_PLAN"]),
  aiReplyInstructions: z.string().trim().max(1000),
});

const previewSchema = z.object({
  // Left out by the campaign form, which previews on the saved settings.
  settings: settingsSchema.optional(),
  campaignInstructions: z.string().max(1000).default(""),
  template: z.string().trim().min(1).max(1000),
  comment: z.string().trim().min(1).max(2200),
  channel: z.enum(["public", "dm"]),
});

const fail = (error: string, status: number) =>
  NextResponse.json({ success: false, error }, { status });

const UNAVAILABLE = "That AI connection is not set up on this server";

export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  const { aiRepliesEnabled, aiReplyProvider, aiReplyInstructions } = context.workspace;
  return NextResponse.json({
    success: true,
    data: {
      settings: { aiRepliesEnabled, aiReplyProvider, aiReplyInstructions },
      available: aiProviderAvailability(),
      canManage: canManageWorkspace(context.role),
    },
  });
}

export async function PUT(request: Request) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!canManageWorkspace(context.role)) return fail("Forbidden", 403);
  const parsed = settingsSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Invalid settings", 400);
  const settings = parsed.data;
  // Turning AI off must always work, even after a key was removed.
  if (settings.aiRepliesEnabled && !aiProviderAvailability()[settings.aiReplyProvider])
    return fail(UNAVAILABLE, 400);
  await prisma.workspace.update({ where: { id: context.workspaceId }, data: settings });
  return NextResponse.json({ success: true });
}

/** Preview: adapt a sample with the settings on screen, saved or not. Sends nothing. */
export async function POST(request: Request) {
  const context = await getCurrentWorkspaceContext();
  if (!context) return fail("Unauthorized", 401);
  if (!canManageWorkspace(context.role)) return fail("Forbidden", 403);
  const parsed = previewSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Invalid sample", 400);
  const { campaignInstructions, template, comment, channel } = parsed.data;
  const settings = parsed.data.settings ?? context.workspace;
  if (!aiProviderAvailability()[settings.aiReplyProvider]) return fail(UNAVAILABLE, 400);
  const data = await adaptReply({
    settings: campaignAiSettings(
      { ...settings, aiRepliesEnabled: true },
      { aiRepliesEnabled: true, aiReplyInstructions: campaignInstructions }
    ),
    template,
    commentText: comment,
    channel,
  });
  return NextResponse.json({ success: true, data });
}
