ALTER TABLE "Automation" ADD COLUMN "answeredReply" TEXT NOT NULL DEFAULT '',
ADD COLUMN "answeredReplySince" TIMESTAMP(3);

CREATE TABLE "CommentFollowUp" (
    "id" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "round" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3),
    "unconfirmed" BOOLEAN NOT NULL DEFAULT false,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentFollowUp_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CommentFollowUp_automationId_commentId_round_key" ON "CommentFollowUp"("automationId", "commentId", "round");

ALTER TABLE "CommentFollowUp" ADD CONSTRAINT "CommentFollowUp_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
