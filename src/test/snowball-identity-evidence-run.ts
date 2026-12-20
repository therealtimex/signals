import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import {
  ensureBrowserConnection,
  registerPlatformTarget,
} from "@/lib/db/queries/platform-targets";
import { acquireSessionLease } from "@/lib/leases/session-lease";
import { buildNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import { SNOWBALL_BROWSER_TARGET_CONFIG_KEY } from "@/lib/workflows/network-snowball-target";
import {
  SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY,
  mintSnowballIdentityScopeToken,
} from "@/lib/workflows/snowball-identity-evidence";

export function createSnowballIdentityEvidenceRun() {
  const template = createTemplate({
    name: "Network Snowball",
    templateType: "prospecting",
    status: "active",
    config: JSON.stringify(buildNetworkSnowballTemplateConfig()),
  });
  const run = createWorkflowRun({
    templateId: template.id,
    workflowType: "search",
    status: "running",
    trigger: "template",
    startedAt: 1_800_000_000,
    config: JSON.stringify(buildNetworkSnowballTemplateConfig()),
  });
  const sessionName = `signals-publish-${run.id}`;
  const ownerHandle = `/in/session-owner-${run.id}`;
  const connection = ensureBrowserConnection({ sessionName });
  const target = registerPlatformTarget({
    connectionId: connection.id,
    platform: "linkedin",
    kind: "profile",
    name: ownerHandle,
    handle: ownerHandle,
    capabilities: ["browse", "publish"],
    source: "test",
  });
  const lease = acquireSessionLease(connection.id, {
    holder: `network-snowball:${run.id}`,
    targetId: target.id,
    intent: "browse",
    ttlSeconds: 1_800,
  });
  const scope = mintSnowballIdentityScopeToken(run.id);
  updateWorkflowRun(run.id, {
    config: JSON.stringify({
      ...buildNetworkSnowballTemplateConfig(),
      [SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]: scope.tokenHash,
      [SNOWBALL_BROWSER_TARGET_CONFIG_KEY]: {
        targetId: target.id,
        platform: "linkedin",
        source: "session",
        sessionName,
        startUrl: `https://www.linkedin.com${ownerHandle}`,
        expectedHandle: ownerHandle,
        verifiedHandle: ownerHandle,
        leaseId: lease.leaseId,
        leaseExpiresAt: lease.expiresAt,
        preparedAt: Math.floor(Date.now() / 1_000),
      },
    }),
  });
  return {
    template,
    run: getWorkflowRun(run.id)!,
    scopeToken: scope.token,
    sessionName,
    ownerHandle,
    connection,
    target,
    lease,
  };
}
