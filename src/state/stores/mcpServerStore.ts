import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { AgentMcpServerBinding, McpServerAccess, McpServerRecord, McpToolRule } from "../../domain/mcpServers.js";
import { agentMcpServers, mcpServers } from "../schema.js";
import * as schema from "../schema.js";

export interface McpServerInput {
  name: string;
  description?: string | undefined;
  url: string;
  /** Header name to already-encrypted value. */
  headers?: Record<string, string> | undefined;
  tools?: McpToolRule[] | undefined;
  codingAccess?: McpServerAccess | undefined;
  reviewAccess?: McpServerAccess | undefined;
  enabled?: boolean | undefined;
}

export interface McpServerStoreApi {
  listMcpServers(): Promise<McpServerRecord[]>;
  getMcpServerById(id: string): Promise<McpServerRecord | null>;
  createMcpServer(input: McpServerInput): Promise<McpServerRecord>;
  updateMcpServer(id: string, partial: Partial<McpServerInput>): Promise<McpServerRecord>;
  /** Update only when the URL and credential snapshot still match the caller's read. */
  updateMcpServerIfUnchanged(
    id: string,
    expected: Pick<McpServerRecord, "url" | "headers">,
    partial: Partial<McpServerInput>,
  ): Promise<McpServerRecord | null>;
  /** Deletes the server and every agent selection of it. */
  deleteMcpServer(id: string): Promise<void>;
  /** The agent's selections, in server-name order, with their servers. */
  getAgentMcpServers(agentId: string): Promise<Array<{ binding: AgentMcpServerBinding; server: McpServerRecord }>>;
  /** Replace the agent's selections. */
  setAgentMcpServers(agentId: string, bindings: readonly AgentMcpServerBinding[]): Promise<void>;
  /** Number of agents that select each server, by server id. */
  countAgentsByMcpServer(): Promise<Map<string, number>>;
}

interface McpServerStoreContext {
  db: BetterSQLite3Database<typeof schema>;
}

function parseJsonRecord(raw: string): Record<string, string> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function parseTools(raw: string): McpToolRule[] {
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed as McpToolRule[] : [];
}

export function createMcpServerStore(context: McpServerStoreContext): McpServerStoreApi {
  const { db } = context;

  function rowToServer(row: typeof mcpServers.$inferSelect): McpServerRecord {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      transport: row.transport,
      url: row.url,
      headers: parseJsonRecord(row.headersJson),
      tools: parseTools(row.toolsJson),
      codingAccess: row.codingAccess,
      reviewAccess: row.reviewAccess,
      enabled: row.enabled === 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async function getMcpServerById(id: string): Promise<McpServerRecord | null> {
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    return row ? rowToServer(row) : null;
  }

  async function listMcpServers(): Promise<McpServerRecord[]> {
    const rows = await db.query.mcpServers.findMany({ orderBy: (table, { asc }) => [asc(table.name)] });
    return rows.map(rowToServer);
  }

  async function createMcpServer(input: McpServerInput): Promise<McpServerRecord> {
    const now = new Date();
    const id = randomUUID();
    await db.insert(mcpServers).values({
      id,
      name: input.name,
      description: input.description ?? "",
      transport: "http",
      url: input.url,
      headersJson: JSON.stringify(input.headers ?? {}),
      toolsJson: JSON.stringify(input.tools ?? []),
      codingAccess: input.codingAccess ?? "read",
      reviewAccess: input.reviewAccess ?? "read",
      enabled: input.enabled === false ? 0 : 1,
      createdAt: now,
      updatedAt: now,
    });
    const created = await getMcpServerById(id);
    if (!created) throw new Error(`Failed to create MCP server '${id}'`);
    return created;
  }

  function updateSet(partial: Partial<McpServerInput>): Partial<typeof mcpServers.$inferInsert> {
    const set: Partial<typeof mcpServers.$inferInsert> = { updatedAt: new Date() };
    if (partial.name !== undefined) set.name = partial.name;
    if (partial.description !== undefined) set.description = partial.description;
    if (partial.url !== undefined) set.url = partial.url;
    if (partial.headers !== undefined) set.headersJson = JSON.stringify(partial.headers);
    if (partial.tools !== undefined) set.toolsJson = JSON.stringify(partial.tools);
    if (partial.codingAccess !== undefined) set.codingAccess = partial.codingAccess;
    if (partial.reviewAccess !== undefined) set.reviewAccess = partial.reviewAccess;
    if (partial.enabled !== undefined) set.enabled = partial.enabled ? 1 : 0;
    return set;
  }

  async function updateMcpServer(id: string, partial: Partial<McpServerInput>): Promise<McpServerRecord> {
    const set = updateSet(partial);
    await db.update(mcpServers).set(set).where(eq(mcpServers.id, id));
    const updated = await getMcpServerById(id);
    if (!updated) throw new Error(`MCP server '${id}' not found`);
    return updated;
  }

  async function updateMcpServerIfUnchanged(
    id: string,
    expected: Pick<McpServerRecord, "url" | "headers">,
    partial: Partial<McpServerInput>,
  ): Promise<McpServerRecord | null> {
    const result = await db.update(mcpServers).set(updateSet(partial)).where(and(
      eq(mcpServers.id, id),
      eq(mcpServers.url, expected.url),
      eq(mcpServers.headersJson, JSON.stringify(expected.headers)),
    ));
    if (result.changes === 0) return null;
    const updated = await getMcpServerById(id);
    if (!updated) throw new Error(`MCP server '${id}' not found after conditional update`);
    return updated;
  }

  function deleteMcpServer(id: string): Promise<void> {
    db.transaction((transaction) => {
      transaction.delete(agentMcpServers).where(eq(agentMcpServers.mcpServerId, id)).run();
      transaction.delete(mcpServers).where(eq(mcpServers.id, id)).run();
    });
    return Promise.resolve();
  }

  async function getAgentMcpServers(agentId: string): Promise<Array<{ binding: AgentMcpServerBinding; server: McpServerRecord }>> {
    const rows = await db
      .select({ binding: agentMcpServers, server: mcpServers })
      .from(agentMcpServers)
      .innerJoin(mcpServers, eq(agentMcpServers.mcpServerId, mcpServers.id))
      .where(eq(agentMcpServers.agentId, agentId))
      .orderBy(mcpServers.name);
    return rows.map((row) => ({
      binding: { mcpServerId: row.binding.mcpServerId, allowWrite: row.binding.allowWrite === 1 },
      server: rowToServer(row.server),
    }));
  }

  function setAgentMcpServers(agentId: string, bindings: readonly AgentMcpServerBinding[]): Promise<void> {
    const now = new Date();
    db.transaction((transaction) => {
      transaction.delete(agentMcpServers).where(eq(agentMcpServers.agentId, agentId)).run();
      for (const binding of bindings) {
        transaction.insert(agentMcpServers).values({
          agentId,
          mcpServerId: binding.mcpServerId,
          allowWrite: binding.allowWrite ? 1 : 0,
          createdAt: now,
        }).run();
      }
    });
    return Promise.resolve();
  }

  async function countAgentsByMcpServer(): Promise<Map<string, number>> {
    const rows = await db.select({ mcpServerId: agentMcpServers.mcpServerId }).from(agentMcpServers);
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.mcpServerId, (counts.get(row.mcpServerId) ?? 0) + 1);
    return counts;
  }

  return {
    listMcpServers,
    getMcpServerById,
    createMcpServer,
    updateMcpServer,
    updateMcpServerIfUnchanged,
    deleteMcpServer,
    getAgentMcpServers,
    setAgentMcpServers,
    countAgentsByMcpServer,
  };
}
