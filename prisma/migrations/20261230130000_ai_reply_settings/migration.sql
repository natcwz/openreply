CREATE TYPE "AiReplyProvider" AS ENUM ('API', 'CLAUDE_PLAN');
ALTER TABLE "Workspace" ADD COLUMN "aiRepliesEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "aiReplyProvider" "AiReplyProvider" NOT NULL DEFAULT 'API',
ADD COLUMN "aiReplyInstructions" TEXT NOT NULL DEFAULT '';
