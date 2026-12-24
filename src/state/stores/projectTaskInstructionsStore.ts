import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { projectAccessPolicyPrefix, readProjectOverrides, type ProjectTaskInstructionsStore } from "../../domain/projectTaskInstructions.js";
import { TERMINAL_STATES, type ProjectId } from "../../interfaces.js";
import * as schema from "../schema.js";
import { insertPromptWithHistory } from "./promptStore.js";

export function createProjectTaskInstructionsStore(
  db: BetterSQLite3Database<typeof schema>,
  raw: Database.Database,
): ProjectTaskInstructionsStore {
  const { projects, agents, integrations, prompts, tasks, policies, policyRules } = schema;
  const revisionKey = randomBytes(32);

  function readSnapshot(id: ProjectId): { readonly revision: string; readonly name: string; readonly overrides: Record<string, unknown> | null } | null {
    const binding = db.select({
      id: projects.id, name: projects.name, type: projects.type, owner: projects.ownerUserId,
      overrideJson: projects.agentOverrideJson, agent: agents,
      integration: {
        id: integrations.id, provider: integrations.provider, enabled: integrations.enabled, owner: integrations.ownerUserId,
      },
    }).from(projects)
      .innerJoin(agents, eq(projects.agentId, agents.id))
      .leftJoin(integrations, eq(agents.integrationId, integrations.id))
      .where(eq(projects.id, id)).get();
    if (!binding) return null;
    const overrides = readProjectOverrides(binding.overrideJson);
    const override = overrides?.["instructionsPromptId"];
    const ids = [binding.agent.instructionsPromptId, override]
      .flatMap((value) => typeof value === "string" && value.trim() ? [value.trim()] : []);
    const sources = ids.length === 0 ? [] : db.select().from(prompts)
      .where(inArray(prompts.id, ids)).orderBy(prompts.id).all();
    const revision = createHmac("sha256", revisionKey).update(JSON.stringify([binding, sources])).digest("hex");
    return { revision, name: binding.name, overrides };
  }

  const change = raw.transaction<ProjectTaskInstructionsStore["changeProjectTaskInstructions"]>((id, input) => {
    const current = readSnapshot(id);
    if (!current || current.revision !== input.revision) return { status: "stale" };
    const overrides = current.overrides;
    if (!overrides) return { status: "invalid" };
    if (input.action === "reset" && !Object.hasOwn(overrides, "instructionsPromptId")) {
      return { status: "invalid" };
    }

    const activeTasks = db.select({
      taskId: tasks.taskId, ticketId: tasks.ticketId, ticketTitle: tasks.ticketTitle, taskType: tasks.taskType, state: tasks.state,
    }).from(tasks).where(and(
      eq(tasks.projectId, id), isNull(tasks.deletedAt), notInArray(tasks.state, [...TERMINAL_STATES]),
    )).orderBy(tasks.taskId).all();
    const confirmed = new Set(input.confirmedActiveTaskIds);
    if (activeTasks.some(({ taskId }) => !confirmed.has(taskId))) return { status: "confirmation_required", activeTasks };

    const now = new Date();
    let promptId: string | null = null;
    if (input.action === "save") {
      promptId = `prompt-${randomUUID()}`;
      insertPromptWithHistory(db, {
        id: promptId, label: `${current.name} — task instructions`, promptType: "instructions",
        content: input.content, ownerUserId: input.ownerUserId, createdAt: now, updatedAt: now,
      });
      overrides["instructionsPromptId"] = promptId;

      // Project group grants are additive. This is a fresh prompt id, so only the
      // new linked grants need to be appended; all earlier/manual grants stay put.
      const prefix = projectAccessPolicyPrefix(id);
      const projectPolicies = db.select({ id: policies.id }).from(policies)
        .where(sql`substr(${policies.id}, 1, ${prefix.length}) = ${prefix}`).all();
      for (const policy of projectPolicies) {
        db.insert(policyRules).values(["prompt.read", "prompt.write"].map((permission) => ({
          id: randomUUID(), policyId: policy.id, permission, resourceId: promptId, createdAt: now,
        }))).run();
      }
    } else {
      delete overrides["instructionsPromptId"];
    }
    db.update(projects).set({
      agentOverrideJson: Object.keys(overrides).length === 0 ? null : JSON.stringify(overrides), updatedAt: now,
    }).where(eq(projects.id, id)).run();
    return { status: "saved", promptId };
  });

  return {
    getProjectTaskInstructionsRevision: (id) => readSnapshot(id)?.revision ?? null,
    changeProjectTaskInstructions: (id, input) => change.immediate(id, input),
  };
}
