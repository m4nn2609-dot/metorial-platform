-- CreateEnum
CREATE TYPE "ScriptAstCacheFormat" AS ENUM ('ast', 'bundle');

-- CreateEnum
CREATE TYPE "ScriptSnippetStatus" AS ENUM ('active', 'archived');

-- CreateTable
CREATE TABLE "ScriptAstCache" (
    "oid" BIGSERIAL NOT NULL,
    "format" "ScriptAstCacheFormat" NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "astVersion" INTEGER NOT NULL,
    "ast" BYTEA NOT NULL,
    "astBytes" INTEGER NOT NULL,
    "lastUsedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "snippetOid" BIGINT NOT NULL,

    CONSTRAINT "ScriptAstCache_pkey" PRIMARY KEY ("oid")
);

-- CreateTable
CREATE TABLE "ScriptErrorSample" (
    "oid" BIGSERIAL NOT NULL,
    "id" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "phase" TEXT,
    "message" TEXT NOT NULL,
    "sample" JSONB NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "snippetOid" BIGINT NOT NULL,

    CONSTRAINT "ScriptErrorSample_pkey" PRIMARY KEY ("oid")
);

-- CreateTable
CREATE TABLE "ScriptErrorBucketOccurrence" (
    "oid" BIGSERIAL NOT NULL,
    "id" TEXT NOT NULL,
    "bucketStartAt" TIMESTAMP(3) NOT NULL,
    "bucketEndAt" TIMESTAMP(3) NOT NULL,
    "count" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "usageBucketOid" BIGINT NOT NULL,
    "errorSampleOid" BIGINT NOT NULL,
    "snippetOid" BIGINT NOT NULL,

    CONSTRAINT "ScriptErrorBucketOccurrence_pkey" PRIMARY KEY ("oid")
);

-- CreateTable
CREATE TABLE "ScriptSnippet" (
    "oid" BIGSERIAL NOT NULL,
    "id" TEXT NOT NULL,
    "status" "ScriptSnippetStatus" NOT NULL DEFAULT 'active',
    "name" TEXT,
    "description" TEXT,
    "entry" TEXT NOT NULL,
    "files" JSONB NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "sourceBytes" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" TIMESTAMP(3),
    "organizationOid" BIGINT,
    "instanceOid" BIGINT,

    CONSTRAINT "ScriptSnippet_pkey" PRIMARY KEY ("oid")
);

-- CreateTable
CREATE TABLE "ScriptUsageBucket" (
    "oid" BIGSERIAL NOT NULL,
    "id" TEXT NOT NULL,
    "bucketStartAt" TIMESTAMP(3) NOT NULL,
    "bucketEndAt" TIMESTAMP(3) NOT NULL,
    "executionCount" BIGINT NOT NULL DEFAULT 0,
    "successCount" BIGINT NOT NULL DEFAULT 0,
    "errorCount" BIGINT NOT NULL DEFAULT 0,
    "astCacheHitCount" BIGINT NOT NULL DEFAULT 0,
    "astCacheMissCount" BIGINT NOT NULL DEFAULT 0,
    "wallMsSum" BIGINT NOT NULL DEFAULT 0,
    "wallMsMax" BIGINT NOT NULL DEFAULT 0,
    "activeMsSum" BIGINT NOT NULL DEFAULT 0,
    "fuelConsumedSum" BIGINT NOT NULL DEFAULT 0,
    "externalCallsSum" BIGINT NOT NULL DEFAULT 0,
    "peakBytesMax" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "snippetOid" BIGINT NOT NULL,

    CONSTRAINT "ScriptUsageBucket_pkey" PRIMARY KEY ("oid")
);

-- CreateIndex
CREATE UNIQUE INDEX "ScriptAstCache_snippetOid_key" ON "ScriptAstCache"("snippetOid");

-- CreateIndex
CREATE INDEX "ScriptAstCache_lastUsedAt_idx" ON "ScriptAstCache"("lastUsedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptErrorSample_id_key" ON "ScriptErrorSample"("id");

-- CreateIndex
CREATE INDEX "ScriptErrorSample_lastSeenAt_idx" ON "ScriptErrorSample"("lastSeenAt");

-- CreateIndex
CREATE INDEX "ScriptErrorSample_snippetOid_lastSeenAt_idx" ON "ScriptErrorSample"("snippetOid", "lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptErrorSample_snippetOid_hash_key" ON "ScriptErrorSample"("snippetOid", "hash");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptErrorBucketOccurrence_id_key" ON "ScriptErrorBucketOccurrence"("id");

-- CreateIndex
CREATE INDEX "ScriptErrorBucketOccurrence_bucketStartAt_idx" ON "ScriptErrorBucketOccurrence"("bucketStartAt");

-- CreateIndex
CREATE INDEX "ScriptErrorBucketOccurrence_snippetOid_bucketStartAt_idx" ON "ScriptErrorBucketOccurrence"("snippetOid", "bucketStartAt");

-- CreateIndex
CREATE INDEX "ScriptErrorBucketOccurrence_errorSampleOid_bucketStartAt_idx" ON "ScriptErrorBucketOccurrence"("errorSampleOid", "bucketStartAt");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptErrorBucketOccurrence_usageBucketOid_errorSampleOid_key" ON "ScriptErrorBucketOccurrence"("usageBucketOid", "errorSampleOid");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptSnippet_id_key" ON "ScriptSnippet"("id");

-- CreateIndex
CREATE INDEX "ScriptSnippet_organizationOid_status_idx" ON "ScriptSnippet"("organizationOid", "status");

-- CreateIndex
CREATE INDEX "ScriptSnippet_instanceOid_status_idx" ON "ScriptSnippet"("instanceOid", "status");

-- CreateIndex
CREATE INDEX "ScriptSnippet_status_oid_idx" ON "ScriptSnippet"("status", "oid");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptUsageBucket_id_key" ON "ScriptUsageBucket"("id");

-- CreateIndex
CREATE INDEX "ScriptUsageBucket_bucketStartAt_idx" ON "ScriptUsageBucket"("bucketStartAt");

-- CreateIndex
CREATE INDEX "ScriptUsageBucket_snippetOid_bucketStartAt_idx" ON "ScriptUsageBucket"("snippetOid", "bucketStartAt");

-- CreateIndex
CREATE UNIQUE INDEX "ScriptUsageBucket_snippetOid_bucketStartAt_key" ON "ScriptUsageBucket"("snippetOid", "bucketStartAt");

-- AddForeignKey
ALTER TABLE "ScriptAstCache" ADD CONSTRAINT "ScriptAstCache_snippetOid_fkey" FOREIGN KEY ("snippetOid") REFERENCES "ScriptSnippet"("oid") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptErrorSample" ADD CONSTRAINT "ScriptErrorSample_snippetOid_fkey" FOREIGN KEY ("snippetOid") REFERENCES "ScriptSnippet"("oid") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptErrorBucketOccurrence" ADD CONSTRAINT "ScriptErrorBucketOccurrence_usageBucketOid_fkey" FOREIGN KEY ("usageBucketOid") REFERENCES "ScriptUsageBucket"("oid") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptErrorBucketOccurrence" ADD CONSTRAINT "ScriptErrorBucketOccurrence_errorSampleOid_fkey" FOREIGN KEY ("errorSampleOid") REFERENCES "ScriptErrorSample"("oid") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptErrorBucketOccurrence" ADD CONSTRAINT "ScriptErrorBucketOccurrence_snippetOid_fkey" FOREIGN KEY ("snippetOid") REFERENCES "ScriptSnippet"("oid") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptSnippet" ADD CONSTRAINT "ScriptSnippet_organizationOid_fkey" FOREIGN KEY ("organizationOid") REFERENCES "Organization"("oid") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptSnippet" ADD CONSTRAINT "ScriptSnippet_instanceOid_fkey" FOREIGN KEY ("instanceOid") REFERENCES "Instance"("oid") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScriptUsageBucket" ADD CONSTRAINT "ScriptUsageBucket_snippetOid_fkey" FOREIGN KEY ("snippetOid") REFERENCES "ScriptSnippet"("oid") ON DELETE CASCADE ON UPDATE CASCADE;
