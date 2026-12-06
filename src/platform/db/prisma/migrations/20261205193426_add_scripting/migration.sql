-- AlterTable
ALTER TABLE "ScriptSnippet" ADD COLUMN     "runtime" TEXT NOT NULL DEFAULT 'default',
ADD COLUMN     "runtimeVersion" TEXT NOT NULL DEFAULT '1';

-- CreateIndex
CREATE INDEX "ScriptSnippet_organizationOid_runtime_status_idx" ON "ScriptSnippet"("organizationOid", "runtime", "status");

-- CreateIndex
CREATE INDEX "ScriptSnippet_runtime_runtimeVersion_status_idx" ON "ScriptSnippet"("runtime", "runtimeVersion", "status");
