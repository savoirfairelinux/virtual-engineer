import { mkdir, readFile, writeFile } from "fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "path";
import { and, desc, eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { Prompt, PromptHistoryStore, PromptStore, PromptType } from "../../interfaces.js";
import { prompts, promptVersions } from "../schema.js";
import * as schema from "../schema.js";
import { BUILT_IN_PROMPT_IDS } from "../../domain/prompts.js";

export interface PromptStoreApi extends PromptStore {
  readonly history: PromptHistoryStore;
  seedBuiltInPrompts(): Promise<void>;
}

interface PromptStoreContext {
  db: BetterSQLite3Database<typeof schema>;
  dbDir: string;
}

const BUILT_IN_SYSTEM_PROMPT_IDS = new Set([
  "system_generic_code",
  "system_review",
]);

function builtInPromptType(id: string): PromptType {
  return BUILT_IN_SYSTEM_PROMPT_IDS.has(id) ? "system" : "instructions";
}

export function insertPromptWithHistory(
  db: Pick<BetterSQLite3Database<typeof schema>, "insert">,
  row: typeof prompts.$inferInsert,
): typeof prompts.$inferSelect {
  const saved = db.insert(prompts).values(row).returning().get();
  if (!BUILT_IN_PROMPT_IDS.has(saved.id)) {
    db.insert(promptVersions).values({
      promptId: saved.id, version: 1, source: "create", content: saved.content, createdAt: saved.updatedAt,
    }).run();
  }
  return saved;
}

export function createPromptStore(context: PromptStoreContext): PromptStoreApi {
  const { db, dbDir } = context;

  function rowToPrompt(row: typeof prompts.$inferSelect): Prompt {
    return {
      id: row.id,
      label: row.label,
      content: row.content,
      promptType: row.promptType === "system" ? "system" : "instructions",
      ownerUserId: row.ownerUserId,
      updatedAt: row.updatedAt,
    };
  }

  async function getPrompts(): Promise<Prompt[]> {
    const rows = await db.query.prompts.findMany({
      orderBy: (prompt, { asc }) => [asc(prompt.id)],
    });
    return rows.map((row) => rowToPrompt(row));
  }

  async function getPrompt(id: string): Promise<Prompt | null> {
    const row = await db.query.prompts.findFirst({
      where: eq(prompts.id, id),
    });
    return row ? rowToPrompt(row) : null;
  }

  async function readPromptOverride(id: string): Promise<string | null> {
    try {
      return await readFile(join(dbDir, "prompts", `${id}.md`), "utf8");
    } catch {
      return null;
    }
  }

  async function writePromptOverride(id: string, content: string): Promise<void> {
    try {
      const dir = join(dbDir, "prompts");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${id}.md`), content, "utf8");
    } catch {
      // Non-fatal: DB is the primary persistence layer.
    }
  }

  async function readPromptFile(relativePath: string): Promise<string> {
    const url = new URL(relativePath, import.meta.url);
    try {
      return await readFile(url, "utf8");
    } catch (err) {
      throw new Error(
        `Required prompt file not found: ${url.pathname} — ensure all files in prompts/ are present before starting the server. (${String(err)})`
      );
    }
  }

  async function loadDefaultPrompts(): Promise<Array<{ id: string; label: string; promptType: PromptType; content: string }>> {
    const entries: Array<{ id: string; label: string; promptType: PromptType; file: string }> = [
      { id: "system_generic_code", label: "System Prompt — Generic (code)", promptType: "system", file: "../../../prompts/system_generic_code.md" },
      { id: "instructions_generic_code", label: "Instructions Prompt — Generic (code)", promptType: "instructions", file: "../../../prompts/instructions_generic_code.md" },
      { id: "instructions_feedback_code", label: "Instructions Prompt — Feedback Cycle (code)", promptType: "instructions", file: "../../../prompts/instructions_feedback_code.md" },
      { id: "system_review", label: "System Prompt — Review", promptType: "system", file: "../../../prompts/system_review.md" },
      { id: "instructions_review", label: "Instructions Prompt — Review", promptType: "instructions", file: "../../../prompts/instructions_review.md" },
    ];

    const results = await Promise.all(
      entries.map(async (entry) => {
        const override = await readPromptOverride(entry.id);
        const content = override ?? await readPromptFile(entry.file);
        return { id: entry.id, label: entry.label, promptType: entry.promptType, content };
      })
    );
    return results;
  }

  async function seedBuiltInPrompts(): Promise<void> {
    const now = new Date();
    const defaults = await loadDefaultPrompts();

    for (const prompt of defaults) {
      const existing = await getPrompt(prompt.id);
      if (existing) {
        if (existing.content !== prompt.content) {
          await db
            .update(prompts)
            .set({ content: prompt.content, updatedAt: now })
            .where(eq(prompts.id, prompt.id));
        }
        continue;
      }

      await db.insert(prompts).values({
        id: prompt.id,
        label: prompt.label,
        content: prompt.content,
        promptType: prompt.promptType,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
  function latestVersion(tx: Transaction, id: string): number | undefined {
    return tx.select({ version: promptVersions.version }).from(promptVersions)
      .where(eq(promptVersions.promptId, id)).orderBy(desc(promptVersions.version)).get()?.version;
  }

  function insertPrompt(tx: Transaction, row: typeof prompts.$inferInsert): Prompt {
    return rowToPrompt(insertPromptWithHistory(tx, row));
  }

  function updateVersionedContent(
    tx: Transaction,
    existing: typeof prompts.$inferSelect,
    content: string,
    previousVersion: number,
    restoredFromVersion: number | null,
  ): Prompt {
    const now = new Date();
    const saved = tx.update(prompts).set({ content, updatedAt: now }).where(eq(prompts.id, existing.id)).returning().get();
    tx.insert(promptVersions).values({
      promptId: existing.id, version: previousVersion + 1, content, createdAt: now,
      source: restoredFromVersion === null ? "update" : "rollback", restoredFromVersion,
    }).run();
    return rowToPrompt(saved);
  }

  function saveCustomContent(tx: Transaction, existing: typeof prompts.$inferSelect, content: string): {
    readonly prompt: Prompt; readonly version: number; readonly changed: boolean;
  } {
    let version = latestVersion(tx, existing.id);
    if (version === undefined) {
      version = 1;
      tx.insert(promptVersions).values({
        promptId: existing.id, version, content: existing.content, createdAt: existing.updatedAt, source: "baseline",
      }).run();
    }
    if (content === existing.content) return { prompt: rowToPrompt(existing), version, changed: false };
    return { prompt: updateVersionedContent(tx, existing, content, version, null), version: version + 1, changed: true };
  }

  const history: PromptHistoryStore = {
    listVersions(id) {
      return Promise.resolve(db.select({
        version: promptVersions.version, source: promptVersions.source,
        createdAt: promptVersions.createdAt, restoredFromVersion: promptVersions.restoredFromVersion,
      }).from(promptVersions).where(eq(promptVersions.promptId, id)).orderBy(desc(promptVersions.version)));
    },
    getVersion(id, version) {
      return db.query.promptVersions.findFirst({
        columns: { promptId: false },
        where: and(eq(promptVersions.promptId, id), eq(promptVersions.version, version)),
      }).then((row) => row ?? null);
    },
    updateContent(id, content) {
      return Promise.resolve().then(() => db.transaction((tx) => {
        if (BUILT_IN_PROMPT_IDS.has(id)) return null;
        const existing = tx.select().from(prompts).where(eq(prompts.id, id)).get();
        return existing ? saveCustomContent(tx, existing, content) : null;
      }, { behavior: "immediate" }));
    },
    rollback(id, version, expectedVersion) {
      return Promise.resolve().then(() => db.transaction((tx) => {
        if (BUILT_IN_PROMPT_IDS.has(id)) return { status: "not-found" } as const;
        const existing = tx.select().from(prompts).where(eq(prompts.id, id)).get();
        if (!existing) return { status: "not-found" } as const;
        if (latestVersion(tx, id) !== expectedVersion) return { status: "stale" } as const;
        const target = tx.select({ content: promptVersions.content }).from(promptVersions)
          .where(and(eq(promptVersions.promptId, id), eq(promptVersions.version, version))).get();
        if (!target) return { status: "not-found" } as const;
        if (version >= expectedVersion) return { status: "not-historical" } as const;
        const prompt = updateVersionedContent(tx, existing, target.content, expectedVersion, version);
        return { status: "restored", prompt, version: expectedVersion + 1 } as const;
      }, { behavior: "immediate" }));
    },
  };

  async function upsertPrompt(id: string, content: string): Promise<Prompt> {
    const now = new Date();
    const builtin = BUILT_IN_PROMPT_IDS.has(id);
    const result = db.transaction((tx) => {
      const existing = tx.select().from(prompts).where(eq(prompts.id, id)).get();
      if (!existing) {
        return insertPrompt(tx, { id, label: id, content, promptType: builtInPromptType(id), createdAt: now, updatedAt: now });
      }
      if (!builtin) return saveCustomContent(tx, existing, content).prompt;
      return rowToPrompt(tx.update(prompts).set({ content, updatedAt: now }).where(eq(prompts.id, id)).returning().get());
    }, { behavior: "immediate" });
    if (builtin) await writePromptOverride(id, content);
    return result;
  }

  function createPrompt(
    label: string,
    content: string,
    promptType: PromptType,
    ownerUserId?: string | null
  ): Promise<Prompt> {
    return Promise.resolve().then(() => {
      if (!label.trim()) throw new Error("Prompt label must not be empty");
      const id = `prompt-${randomUUID()}`;
      const now = new Date();
      return db.transaction((tx) => insertPrompt(tx, {
        id,
        label,
        content,
        promptType,
        ownerUserId: ownerUserId ?? null,
        createdAt: now,
        updatedAt: now,
      }));
    });
  }

  async function deletePrompt(id: string): Promise<void> {
    const existing = await getPrompt(id);
    if (!existing) {
      throw new Error(`Prompt not found: "${id}"`);
    }
    if (BUILT_IN_PROMPT_IDS.has(id)) {
      throw new Error(`Cannot delete built-in prompt: "${id}"`);
    }

    await db.delete(prompts).where(eq(prompts.id, id));
  }

  return {
    history,
    getPrompts,
    getPrompt,
    upsertPrompt,
    createPrompt,
    deletePrompt,
    seedBuiltInPrompts,
  };
}
