CREATE TABLE "QaHubRunAudit" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "organizationUrl" TEXT NOT NULL,
    "project" TEXT NOT NULL,
    "pipelineId" INTEGER NOT NULL,
    "runId" INTEGER,
    "branch" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "triggeredBy" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "triggeredAt" DATETIME
);

CREATE UNIQUE INDEX "QaHubRunAudit_organizationUrl_project_runId_key"
ON "QaHubRunAudit"("organizationUrl", "project", "runId");
