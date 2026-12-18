-- AlterEnum
ALTER TYPE "DmStatus" ADD VALUE 'FLOW_COMPLETED';

-- CreateEnum
CREATE TYPE "FlowStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "flowEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "flowSteps" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "flowDoneMessage" TEXT,
ADD COLUMN     "firstDmTrigger" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "FlowSession" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "currentStep" INTEGER NOT NULL DEFAULT 0,
    "answers" JSONB NOT NULL DEFAULT '[]',
    "status" "FlowStatus" NOT NULL DEFAULT 'ACTIVE',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "FlowSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DmContact" (
    "id" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL,

    CONSTRAINT "DmContact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FollowerWelcome" (
    "id" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "followerPk" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "sentAt" TIMESTAMP(3),
    "linkedUserId" TEXT,
    "linkedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FollowerWelcome_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FlowSession_automationId_userId_key" ON "FlowSession"("automationId", "userId");

-- CreateIndex
CREATE INDEX "FlowSession_instagramAccountId_userId_status_idx" ON "FlowSession"("instagramAccountId", "userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "DmContact_instagramAccountId_userId_key" ON "DmContact"("instagramAccountId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "FollowerWelcome_instagramAccountId_followerPk_key" ON "FollowerWelcome"("instagramAccountId", "followerPk");

-- CreateIndex
CREATE INDEX "FollowerWelcome_instagramAccountId_username_idx" ON "FollowerWelcome"("instagramAccountId", "username");

-- AddForeignKey
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DmContact" ADD CONSTRAINT "DmContact_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowerWelcome" ADD CONSTRAINT "FollowerWelcome_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
