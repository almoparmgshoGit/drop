-- Walkie-talkie cues uploaded by an admin; each app falls back to its own sound when a cue has none.
CREATE TABLE "RadioSound" (
    "cue" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "fileName" TEXT,
    "data" BYTEA NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RadioSound_pkey" PRIMARY KEY ("cue")
);
