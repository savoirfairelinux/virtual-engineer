import type { IncomingMessage } from "node:http";
import type { IntegrationStore, ProjectRecord } from "../interfaces.js";
import { getProviderDescriptor, type ProviderCapabilities } from "../plugins/registry.js";
import type { ProjectsRouteStore } from "./adminProjectsShared.js";
import { requestCanAccessResource } from "./authContext.js";
import type { BindingDiagnosticTarget, ProjectConfigurationDiagnostic } from "./projectConfigurationDiagnostics.js";

export type WorkflowBindingStore = Pick<ProjectsRouteStore, "getProjectTicketSource" | "listProjectPushTargets" | "getProjectReviewConfig">;

const readPermissions = { agent: "agent.read", integration: "integration.read", prompt: "prompt.read" } as const;
type ReferenceType = keyof typeof readPermissions;
type Reference<T> =
  | { readonly status: "resolved"; readonly record: T }
  | { readonly status: "missing" }
  | { readonly status: "unavailable" };

async function readSaved<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

export async function readConfigurationReference<T extends { readonly id: string; readonly ownerUserId?: string | null }>(
  req: IncomingMessage,
  type: ReferenceType,
  id: string,
  read: () => Promise<T | null>,
): Promise<Reference<T>> {
  const record = await readSaved(read);
  if (record === undefined || !requestCanAccessResource(req, readPermissions[type], {
    type, id: record?.id ?? id, ownerUserId: record === null ? undefined : record.ownerUserId ?? null,
  })) return { status: "unavailable" };
  return record === null ? { status: "missing" } : { status: "resolved", record };
}

async function checkBindingIntegrations(
  req: IncomingMessage,
  store: Pick<IntegrationStore, "getIntegration"> | undefined,
  target: BindingDiagnosticTarget,
  capability: keyof ProviderCapabilities,
  ids: readonly string[],
): Promise<readonly ProjectConfigurationDiagnostic[]> {
  const issues = await Promise.all([...new Set(ids)].map(async (id) => {
    if (!store) return "unavailable";
    const integration = await readConfigurationReference(req, "integration", id, () => store.getIntegration(id));
    if (integration.status === "unavailable") return "unavailable";
    if (integration.status === "missing") return "integration-missing";
    if (!integration.record.enabled) return "integration-disabled";
    if (!getProviderDescriptor(integration.record.provider)?.capabilities[capability]) return "integration-unsupported";
    return null;
  }));
  return [...new Set(issues)].flatMap((issue) => issue === null ? [] : [{ target, issue }]);
}

export async function diagnoseWorkflowBindings(
  req: IncomingMessage,
  store: WorkflowBindingStore,
  integrationStore: Pick<IntegrationStore, "getIntegration"> | undefined,
  project: ProjectRecord,
): Promise<readonly ProjectConfigurationDiagnostic[]> {
  if (project.type === "review") {
    const target = "review-source";
    const source = await readSaved(() => store.getProjectReviewConfig(project.id));
    if (source === undefined) return [{ target, issue: "unavailable" }];
    if (source === null) return [{ target, issue: "missing" }];
    const integration = await checkBindingIntegrations(req, integrationStore, target, "code_review", [source.integrationId]);
    return source.repos.some((repo) => repo.trim()) ? integration : [{ target, issue: "missing-repositories" }, ...integration];
  }

  const [source, targets] = await Promise.all([
    readSaved(() => store.getProjectTicketSource(project.id)),
    readSaved(() => store.listProjectPushTargets(project.id)),
  ]);
  const [ticketIssues, pushIssues] = await Promise.all([
    source === undefined ? [{ target: "ticket-source", issue: "unavailable" }] as const
      : source === null ? [{ target: "ticket-source", issue: "missing" }] as const
        : checkBindingIntegrations(req, integrationStore, "ticket-source", "issue_tracking", [source.integrationId]),
    targets === undefined ? [{ target: "push-targets", issue: "unavailable" }] as const
      : targets.length === 0 ? [{ target: "push-targets", issue: "missing" }] as const
        : checkBindingIntegrations(req, integrationStore, "push-targets", "source_control", targets.map(({ integrationId }) => integrationId)),
  ]);
  return [
    ...(source && !source.ticketProjectKey.trim() ? [{ target: "ticket-source", issue: "missing-project-key" }] as const : []),
    ...ticketIssues, ...pushIssues,
  ];
}
