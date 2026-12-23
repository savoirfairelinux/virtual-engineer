/**
 * Admin routes for remote MCP servers agents may call.
 *
 * Managing servers needs `policy.manage`, like runtime policies: a server
 * widens what agent sandboxes can reach and carries credentials. Header values
 * are encrypted at rest and returned masked; sending the mask back on update
 * keeps the stored value. Agent editors read a credential-free list through
 * `/options` to choose servers for their agents.
 */
import { z } from "zod";
import {
  isMcpServerAccess,
  MCP_SERVER_NAME_PATTERN,
  McpServerConfigError,
  normalizeMcpServerUrl,
  parseMcpToolRules,
  validateMcpHeaderNames,
  type McpServerRecord,
} from "../domain/mcpServers.js";
import { getLogger } from "../logger.js";
import type { McpServerInput, McpServerStoreApi } from "../state/stores/mcpServerStore.js";
import { encryptToken } from "../utils/encryption.js";
import { recordAudit, type AuditCapableStore } from "./adminAudit.js";
import { readBody, SECRET_MASK, writeJson, zodErrorBody } from "./adminRouteUtils.js";
import type { Router } from "./router.js";

const log = getLogger("admin-mcp-servers");

export interface McpServerRouteDeps {
  mcpServerStore?: McpServerStoreApi | undefined;
  auditStore?: AuditCapableStore | undefined;
  adminAuthSecret?: string | undefined;
}

const accessSchema = z.string().refine(isMcpServerAccess, "Access must be none, read or write");

const serverSchema = z.object({
  name: z.string().regex(MCP_SERVER_NAME_PATTERN, "Name must be a lower-case slug of up to 40 characters that does not start with 've-'"),
  description: z.string().max(2000).optional(),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  tools: z.array(z.unknown()).optional(),
  codingAccess: accessSchema.optional(),
  reviewAccess: accessSchema.optional(),
  enabled: z.boolean().optional(),
});

function toApiServer(server: McpServerRecord, agentCount: number): Record<string, unknown> {
  return {
    id: server.id,
    name: server.name,
    description: server.description,
    transport: server.transport,
    url: server.url,
    headers: Object.fromEntries(Object.keys(server.headers).map((name) => [name, SECRET_MASK])),
    tools: server.tools,
    codingAccess: server.codingAccess,
    reviewAccess: server.reviewAccess,
    enabled: server.enabled,
    agentCount,
    createdAt: server.createdAt.toISOString(),
    updatedAt: server.updatedAt.toISOString(),
  };
}

/** Encrypt new header values; a masked value keeps the stored one. */
function encryptHeaders(
  incoming: Record<string, string>,
  existing: Record<string, string>,
  adminAuthSecret: string | undefined,
): Record<string, string> {
  validateMcpHeaderNames(incoming);
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === SECRET_MASK) {
      const stored = existing[name];
      if (stored === undefined) throw new McpServerConfigError(`header '${name}' has no stored value to keep`);
      result[name] = stored;
      continue;
    }
    if (value === "") throw new McpServerConfigError(`header '${name}' must not be empty`);
    if (!adminAuthSecret) {
      throw new McpServerConfigError("ADMIN_AUTH_SECRET must be set to store MCP server headers");
    }
    result[name] = encryptToken(value, adminAuthSecret);
  }
  return result;
}

function isUniqueNameError(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed: mcp_servers\.name/.test(err.message);
}

export function registerMcpServerRoutes(router: Router, deps: McpServerRouteDeps): void {
  const storeOrFail = (res: Parameters<Parameters<Router["add"]>[2]>[1]): McpServerStoreApi | null => {
    if (!deps.mcpServerStore) {
      writeJson(res, 501, { error: "MCP server store not available" });
      return null;
    }
    return deps.mcpServerStore;
  };

  const writeError = (res: Parameters<Parameters<Router["add"]>[2]>[1], err: unknown, action: string): void => {
    if (err instanceof McpServerConfigError) {
      writeJson(res, 400, { error: err.message });
      return;
    }
    if (isUniqueNameError(err)) {
      writeJson(res, 409, { error: "An MCP server with this name already exists" });
      return;
    }
    log.warn({ err }, `${action} MCP server failed`);
    writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  };

  router.add("GET", "/api/admin/mcp-servers", async (_req, res) => {
    const store = storeOrFail(res);
    if (!store) return;
    const [servers, counts] = await Promise.all([store.listMcpServers(), store.countAgentsByMcpServer()]);
    writeJson(res, 200, { servers: servers.map((server) => toApiServer(server, counts.get(server.id) ?? 0)) });
  }, { permission: "policy.manage" });

  // Credential-free view for agent editors choosing servers.
  router.add("GET", "/api/admin/mcp-servers/options", async (_req, res) => {
    const store = storeOrFail(res);
    if (!store) return;
    const servers = await store.listMcpServers();
    writeJson(res, 200, {
      servers: servers.map((server) => ({
        id: server.id,
        name: server.name,
        description: server.description,
        tools: server.tools,
        codingAccess: server.codingAccess,
        reviewAccess: server.reviewAccess,
        enabled: server.enabled,
      })),
    });
  }, { permission: "agent.read", collection: true });

  router.add("POST", "/api/admin/mcp-servers", async (req, res) => {
    const store = storeOrFail(res);
    if (!store) return;
    const parsed = serverSchema.safeParse(await readBody(req) ?? {});
    if (!parsed.success) {
      writeJson(res, 400, zodErrorBody(parsed.error, "Invalid MCP server payload"));
      return;
    }
    try {
      const input: McpServerInput = {
        name: parsed.data.name,
        url: normalizeMcpServerUrl(parsed.data.url),
        headers: encryptHeaders(parsed.data.headers ?? {}, {}, deps.adminAuthSecret),
        tools: parseMcpToolRules(parsed.data.tools ?? []),
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
        ...(parsed.data.codingAccess !== undefined && isMcpServerAccess(parsed.data.codingAccess) ? { codingAccess: parsed.data.codingAccess } : {}),
        ...(parsed.data.reviewAccess !== undefined && isMcpServerAccess(parsed.data.reviewAccess) ? { reviewAccess: parsed.data.reviewAccess } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      };
      const created = await store.createMcpServer(input);
      recordAudit(deps.auditStore, req, {
        action: "mcp_server.create",
        targetType: "mcp_server",
        targetId: created.id,
        details: { name: created.name, url: created.url, codingAccess: created.codingAccess, reviewAccess: created.reviewAccess },
      });
      writeJson(res, 201, { server: toApiServer(created, 0) });
    } catch (err) {
      writeError(res, err, "create");
    }
  }, { permission: "policy.manage" });

  router.add("PUT", "/api/admin/mcp-servers/:id", async (req, res, params) => {
    const store = storeOrFail(res);
    if (!store) return;
    const id = params["id"] ?? "";
    const existing = await store.getMcpServerById(id);
    if (!existing) {
      writeJson(res, 404, { error: "MCP server not found" });
      return;
    }
    const parsed = serverSchema.partial().safeParse(await readBody(req) ?? {});
    if (!parsed.success) {
      writeJson(res, 400, zodErrorBody(parsed.error, "Invalid MCP server payload"));
      return;
    }
    try {
      const partial: Partial<McpServerInput> = {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
        ...(parsed.data.url !== undefined ? { url: normalizeMcpServerUrl(parsed.data.url) } : {}),
        ...(parsed.data.headers !== undefined
          ? { headers: encryptHeaders(parsed.data.headers, existing.headers, deps.adminAuthSecret) }
          : {}),
        ...(parsed.data.tools !== undefined ? { tools: parseMcpToolRules(parsed.data.tools) } : {}),
        ...(parsed.data.codingAccess !== undefined && isMcpServerAccess(parsed.data.codingAccess) ? { codingAccess: parsed.data.codingAccess } : {}),
        ...(parsed.data.reviewAccess !== undefined && isMcpServerAccess(parsed.data.reviewAccess) ? { reviewAccess: parsed.data.reviewAccess } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      };
      // A new URL must not receive the old credentials unless they are re-entered.
      if (partial.url !== undefined && partial.url !== existing.url && parsed.data.headers !== undefined
        && Object.values(parsed.data.headers).includes(SECRET_MASK)) {
        throw new McpServerConfigError("Re-enter the header values when changing the server URL");
      }
      if (partial.url !== undefined && partial.url !== existing.url && parsed.data.headers === undefined
        && Object.keys(existing.headers).length > 0) {
        partial.headers = {};
      }
      const updated = await store.updateMcpServerIfUnchanged(id, existing, partial);
      if (!updated) {
        writeJson(res, 409, { error: "MCP server URL or credentials changed during update; reload and try again" });
        return;
      }
      recordAudit(deps.auditStore, req, {
        action: "mcp_server.update",
        targetType: "mcp_server",
        targetId: id,
        details: { name: updated.name, url: updated.url, codingAccess: updated.codingAccess, reviewAccess: updated.reviewAccess },
      });
      const counts = await store.countAgentsByMcpServer();
      writeJson(res, 200, { server: toApiServer(updated, counts.get(id) ?? 0) });
    } catch (err) {
      writeError(res, err, "update");
    }
  }, { permission: "policy.manage" });

  router.add("DELETE", "/api/admin/mcp-servers/:id", async (req, res, params) => {
    const store = storeOrFail(res);
    if (!store) return;
    const id = params["id"] ?? "";
    const existing = await store.getMcpServerById(id);
    if (!existing) {
      writeJson(res, 404, { error: "MCP server not found" });
      return;
    }
    await store.deleteMcpServer(id);
    recordAudit(deps.auditStore, req, {
      action: "mcp_server.delete",
      targetType: "mcp_server",
      targetId: id,
      details: { name: existing.name },
    });
    writeJson(res, 204, {});
  }, { permission: "policy.manage" });
}
