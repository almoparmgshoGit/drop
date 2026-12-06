-- Team app walkie-talkie: channels, the employees added or invited to them, and the log of transmissions.
CREATE TYPE "RadioChannelKind" AS ENUM ('GENERAL', 'EMERGENCY');
CREATE TYPE "RadioMemberStatus" AS ENUM ('INVITED', 'ACTIVE');

CREATE TABLE "RadioChannel" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "kind" "RadioChannelKind" NOT NULL DEFAULT 'GENERAL',
    "adminOnly" BOOLEAN NOT NULL DEFAULT false,
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "branchId" TEXT,
    "listenOnly" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RadioChannel_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RadioChannel_isActive_sortOrder_idx" ON "RadioChannel"("isActive", "sortOrder");
ALTER TABLE "RadioChannel" ADD CONSTRAINT "RadioChannel_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "RadioChannelMember" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "RadioMemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "canTalk" BOOLEAN NOT NULL DEFAULT true,
    "addedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondedAt" TIMESTAMP(3),
    CONSTRAINT "RadioChannelMember_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RadioChannelMember_channelId_userId_key" ON "RadioChannelMember"("channelId", "userId");
CREATE INDEX "RadioChannelMember_userId_status_idx" ON "RadioChannelMember"("userId", "status");
ALTER TABLE "RadioChannelMember" ADD CONSTRAINT "RadioChannelMember_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "RadioChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RadioChannelMember" ADD CONSTRAINT "RadioChannelMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "RadioTransmission" (
    "id" TEXT NOT NULL,
    "room" TEXT NOT NULL,
    "channelId" TEXT,
    "tripId" TEXT,
    "speakerId" TEXT NOT NULL,
    "speakerName" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RadioTransmission_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RadioTransmission_room_startedAt_idx" ON "RadioTransmission"("room", "startedAt");
CREATE INDEX "RadioTransmission_createdAt_idx" ON "RadioTransmission"("createdAt");

CREATE TABLE "RadioTransmissionAudio" (
    "transmissionId" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    CONSTRAINT "RadioTransmissionAudio_pkey" PRIMARY KEY ("transmissionId")
);
ALTER TABLE "RadioTransmissionAudio" ADD CONSTRAINT "RadioTransmissionAudio_transmissionId_fkey" FOREIGN KEY ("transmissionId") REFERENCES "RadioTransmission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The emergency channel every radio user hears (the design's «طوارئ»).
INSERT INTO "RadioChannel" ("id", "name", "description", "kind", "sortOrder", "updatedAt")
VALUES ('radio-emergency', 'طوارئ', 'قناة الطوارئ: يسمعها ويتحدث فيها كل من يستخدم اللاسلكي', 'EMERGENCY', -100, CURRENT_TIMESTAMP);

-- Supervisors and drivers use the radio from the team app: their ranks gain radio.use.
UPDATE "Rank"
SET "permissions" = array_append("permissions", 'radio.use')
FROM "JobType"
WHERE "JobType"."id" = "Rank"."jobId" AND "JobType"."tripRole" IN ('SUPERVISOR', 'DRIVER') AND NOT ('radio.use' = ANY("Rank"."permissions"));

UPDATE "Rank"
SET "permissions" = array_append("permissions", 'radio.use')
WHERE "id" IN ('rank-supervisor', 'rank-driver') AND NOT ('radio.use' = ANY("permissions"));
