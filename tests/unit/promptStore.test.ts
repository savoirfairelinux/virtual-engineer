/**
 * Unit tests for PromptStore — implemented in SqliteStateStore.
 *
 * Covers CRUD for the `prompts` table: getPrompts, getPrompt, upsertPrompt.
 * Also verifies that the built-in prompts are seeded with default content
 * on first access / DB creation.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { mkdir, readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { SqliteStateStore } from "../../src/state/stateStore.js";
import { tempDatabasePath } from "./helpers/tempDatabase.js";

function tempDbPath(): string {
  // Use a unique subdirectory per test so each store has its own prompt-override
  // directory and cannot interfere with other concurrent tests.
  return tempDatabasePath("ve-prompts-test", { directory: true });
}

describe("SqliteStateStore — PromptStore", () => {
  let store: SqliteStateStore;
  let dbPath: string;

  beforeEach(async () => {
    dbPath = tempDbPath();
    store = await SqliteStateStore.create(dbPath);
  });

  afterEach(() => {
    store.close();
  });

  it("appends snapshots on create, changed content and rollback, but not on a no-op save", async () => {
    const prompt = await store.createPrompt("History", "first", "system");
    await store.upsertPrompt(prompt.id, "second");
    await store.upsertPrompt(prompt.id, "second");

    expect(await store.history.rollback(prompt.id, 1, 2)).toMatchObject({ status: "restored", version: 3 });
    expect(await store.history.rollback(prompt.id, 2, 2)).toEqual({ status: "stale" });
    expect(await store.getPrompt(prompt.id)).toMatchObject({ content: "first", promptType: "system" });
    expect(await store.history.listVersions(prompt.id)).toMatchObject([
      { version: 3, source: "rollback", restoredFromVersion: 1 },
      { version: 2, source: "update", restoredFromVersion: null },
      { version: 1, source: "create", restoredFromVersion: null },
    ]);
    expect(await store.history.getVersion(prompt.id, 2)).toMatchObject({ content: "second" });
    expect(await store.history.listVersions("system_review")).toEqual([]);
  });

  it("rolls back live content when the snapshot insert fails and protects existing snapshots", async () => {
    const prompt = await store.createPrompt("History", "first", "instructions");
    await store.upsertPrompt(prompt.id, "second");
    const raw = new Database(dbPath);
    try {
      expect(() => raw.prepare("UPDATE prompt_versions SET content = 'rewritten'").run()).toThrow(/immutable/);
      expect(() => raw.prepare("DELETE FROM prompt_versions").run()).toThrow(/immutable/);
      expect(() => raw.prepare("INSERT OR REPLACE INTO prompt_versions SELECT * FROM prompt_versions").run()).toThrow(/immutable/);
      raw.exec(`CREATE TRIGGER test_reject_snapshot BEFORE INSERT ON prompt_versions
        BEGIN SELECT RAISE(ABORT, 'test snapshot failure'); END;`);
      await expect(store.upsertPrompt(prompt.id, "third")).rejects.toThrow(/test snapshot failure/);
      await expect(store.history.rollback(prompt.id, 1, 2)).rejects.toThrow(/test snapshot failure/);
      expect(await store.getPrompt(prompt.id)).toMatchObject({ content: "second" });
      expect(await store.history.listVersions(prompt.id)).toHaveLength(2);
    } finally {
      raw.close();
    }
  });

  // ── getPrompts ─────────────────────────────────────────────────────────────

  describe("getPrompts", () => {
    it("seeds only the five canonical built-in prompts with their declared roles", async () => {
      const prompts = await store.getPrompts();

      expect(prompts.map((prompt) => [prompt.id, prompt.promptType])).toEqual([
        ["instructions_feedback_code", "instructions"],
        ["instructions_generic_code", "instructions"],
        ["instructions_review", "instructions"],
        ["system_generic_code", "system"],
        ["system_review", "system"],
      ]);
    });

    it("does not migrate obsolete review prompt override files", async () => {
      store.close();

      const promptsDir = join(dirname(dbPath), "prompts");
      const obsoleteOverride = join(promptsDir, "user_gerrit_review.md");
      await mkdir(promptsDir, { recursive: true });
      await writeFile(obsoleteOverride, "Obsolete review instructions", "utf8");

      store = await SqliteStateStore.create(dbPath);

      expect((await store.getPrompt("instructions_review"))?.content).not.toBe("Obsolete review instructions");
      expect(await readFile(obsoleteOverride, "utf8")).toBe("Obsolete review instructions");
    });

    it("does not delete or migrate unknown legacy-named prompt rows", async () => {
      store.close();
      const raw = new Database(dbPath);
      const now = Math.floor(Date.now() / 1000);
      raw.prepare(
        "INSERT INTO prompts (id, label, content, prompt_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).run("system", "Legacy prompt", "Preserve me", "instructions", now, now);
      raw.close();

      store = await SqliteStateStore.create(dbPath);

      expect(await store.getPrompt("system")).toMatchObject({
        id: "system",
        content: "Preserve me",
        promptType: "instructions",
      });
    });

    it("each built-in prompt has a non-empty label and content", async () => {
      const prompts = await store.getPrompts();

      for (const prompt of prompts) {
        expect(typeof prompt.label).toBe("string");
        expect(prompt.label.length).toBeGreaterThan(0);
        expect(typeof prompt.content).toBe("string");
        expect(prompt.content.length).toBeGreaterThan(0);
        expect(prompt.updatedAt).toBeInstanceOf(Date);
      }
    });

    it("keeps built-in prompt layers provider-neutral and non-overlapping", async () => {
      const prompts = await store.getPrompts();
      const content = (id: string): string => {
        const prompt = prompts.find((candidate) => candidate.id === id);
        expect(prompt, `missing built-in prompt ${id}`).toBeDefined();
        return prompt?.content ?? "";
      };

      const reviewSystem = content("system_review");
      expect(reviewSystem).not.toMatch(/output text only|structured result|json|submission|ve_submit_review/i);
      expect(reviewSystem).not.toMatch(/actionable issues|introduced by the change/i);

      const reviewInstructions = content("instructions_review");
      expect(reviewInstructions).toMatch(/actionable issues introduced by the change/i);

      for (const id of ["instructions_generic_code", "instructions_feedback_code"]) {
        expect(content(id)).not.toMatch(
          /git commit|conventional commits?|change-id|do not push|commit requirements/i
        );
      }

      expect(await store.getPrompt("system_gerrit_review")).toBeNull();
      expect(await store.getPrompt("instructions_github_review")).toBeNull();
    });

    it("returns custom prompts after upsert", async () => {
      await store.upsertPrompt("instructions_review", "Custom instructions content");

      const prompts = await store.getPrompts();
      const instrPrompt = prompts.find((p) => p.id === "instructions_review");

      expect(instrPrompt).toBeDefined();
      expect(instrPrompt!.content).toBe("Custom instructions content");
    });

    it("returns all prompts including newly upserted ones", async () => {
      await store.upsertPrompt("instructions_review", "Instructions v2");

      const prompts = await store.getPrompts();

      expect(prompts).toHaveLength(5);
    });
  });

  // ── getPrompt ──────────────────────────────────────────────────────────────

  describe("getPrompt", () => {
    it("returns the built-in code system prompt with default content", async () => {
      const prompt = await store.getPrompt("system_generic_code");

      expect(prompt).not.toBeNull();
      expect(prompt!.id).toBe("system_generic_code");
      expect(prompt!.label).toMatch(/generic/i);
      expect(prompt!.content.length).toBeGreaterThan(10);
      expect(prompt!.updatedAt).toBeInstanceOf(Date);
    });

    it("returns the built-in review instructions prompt with default content", async () => {
      const prompt = await store.getPrompt("instructions_review");

      expect(prompt).not.toBeNull();
      expect(prompt!.id).toBe("instructions_review");
      expect(prompt!.label).toMatch(/review/i);
      expect(prompt!.content.length).toBeGreaterThan(10);
    });

    it("returns null for an unknown prompt id", async () => {
      const prompt = await store.getPrompt("nonexistent");

      expect(prompt).toBeNull();
    });

    it("coerces unsupported stored prompt roles to instructions", async () => {
      const raw = new Database(dbPath);
      raw.prepare("UPDATE prompts SET prompt_type = 'user' WHERE id = ?")
        .run("instructions_generic_code");
      raw.close();

      const prompt = await store.getPrompt("instructions_generic_code");

      expect(prompt?.promptType).toBe("instructions");
    });

    it("returns the updated content after upsert", async () => {
      const newContent = "You are a test engineer. Only write tests.";
      await store.upsertPrompt("instructions_review", newContent);

      const prompt = await store.getPrompt("instructions_review");

      expect(prompt!.content).toBe(newContent);
    });
  });

  // ── upsertPrompt ───────────────────────────────────────────────────────────

  describe("upsertPrompt", () => {
    it("creates a new prompt record when none exists", async () => {
      const result = await store.upsertPrompt("custom-instructions", "New instructions content");

      expect(result.id).toBe("custom-instructions");
      expect(result.content).toBe("New instructions content");
      expect(result.updatedAt).toBeInstanceOf(Date);
    });

    it("recreates a missing built-in system prompt with its declared role", async () => {
      const raw = new Database(dbPath);
      raw.prepare("DELETE FROM prompts WHERE id = ?").run("system_review");
      raw.close();

      const result = await store.upsertPrompt("system_review", "Restored system prompt");

      expect(result.promptType).toBe("system");
    });

    it("updates an existing prompt when called again with the same id", async () => {
      await store.upsertPrompt("instructions_review", "First version");
      const updated = await store.upsertPrompt("instructions_review", "Second version");

      expect(updated.id).toBe("instructions_review");
      expect(updated.content).toBe("Second version");
    });

    it("preserves the label field when updating content", async () => {
      const initial = await store.getPrompt("instructions_review");
      const originalLabel = initial!.label;

      await store.upsertPrompt("instructions_review", "Updated content");
      const afterUpdate = await store.getPrompt("instructions_review");

      expect(afterUpdate!.label).toBe(originalLabel);
    });

    it("updates updatedAt timestamp on each upsert", async () => {
      const before = await store.upsertPrompt("instructions_review", "v1");
      // Small delay to ensure timestamps differ
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      const after = await store.upsertPrompt("instructions_review", "v2");

      expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
    });

    it("returns the persisted prompt (verifiable via getPrompt)", async () => {
      const content = "You are a diligent software engineer.";
      await store.upsertPrompt("instructions_review", content);

      const retrieved = await store.getPrompt("instructions_review");

      expect(retrieved!.content).toBe(content);
    });

    it("stores multi-line content with newlines intact", async () => {
      const multilineContent = "Line 1\nLine 2\n\nLine 4 after blank";
      await store.upsertPrompt("instructions_review", multilineContent);

      const retrieved = await store.getPrompt("instructions_review");

      expect(retrieved!.content).toBe(multilineContent);
    });

    it("stores large content without truncation", async () => {
      const largeContent = "x".repeat(10_000);
      await store.upsertPrompt("instructions_review", largeContent);

      const retrieved = await store.getPrompt("instructions_review");

      expect(retrieved!.content).toHaveLength(10_000);
    });
  });

  // ── isolation between databases ────────────────────────────────────────────

  describe("isolation across store instances", () => {
    it("changes in one store instance are not visible in a second store on a different db", async () => {
      await store.upsertPrompt("instructions_review", "store1 content");

      const store2 = await SqliteStateStore.create(tempDbPath());
      try {
        const prompt = await store2.getPrompt("instructions_review");
        // store2 has different db path — it should have the default, not "store1 content"
        expect(prompt!.content).not.toBe("store1 content");
      } finally {
        store2.close();
      }
    });
  });

  // ── createPrompt ───────────────────────────────────────────────────────────

  describe("createPrompt", () => {
    it("persists the creating user as the prompt owner", async () => {
      await store.createUser({
        id: "user-1",
        username: "prompt-owner",
        passwordHash: "scrypt:16384:8:1:salt:hash",
        role: "viewer",
      });
      const prompt = await store.createPrompt(
        "Owned Prompt",
        "private content",
        "instructions",
        "user-1"
      );

      expect(prompt.ownerUserId).toBe("user-1");
      await expect(store.getPrompt(prompt.id)).resolves.toMatchObject({
        ownerUserId: "user-1",
      });
    });

    it("creates a new prompt with user-provided label and generated id", async () => {
      const prompt = await store.createPrompt("My Custom Prompt", "This is custom content", "instructions");

      expect(prompt.id).toBeDefined();
      expect(prompt.id).not.toBeNull();
      expect(prompt.label).toBe("My Custom Prompt");
      expect(prompt.content).toBe("This is custom content");
    });

    it("generates an opaque id independent of the label", async () => {
      const prompt = await store.createPrompt("My Test Prompt", "content", "instructions");

      expect(prompt.id).toMatch(/^prompt-[0-9a-f-]{36}$/);
    });

    it("creates independent prompts with the same label", async () => {
      const first = await store.createPrompt("Test Prompt", "content1", "instructions");
      const second = await store.createPrompt("Test Prompt", "content2", "instructions");

      expect(second.id).not.toBe(first.id);
      expect((await store.getPrompt(first.id))?.content).toBe("content1");
      expect((await store.getPrompt(second.id))?.content).toBe("content2");
    });

    it("rejects invalid (empty) labels", async () => {
      await expect(
        store.createPrompt("", "content", "instructions")
      ).rejects.toThrow(/invalid|empty|label/i);
    });

    it("accepts special characters in labels while keeping opaque ids", async () => {
      const prompt = await store.createPrompt("My@Test#Prompt!", "content", "instructions");

      expect(prompt.id).toMatch(/^prompt-[0-9a-f-]{36}$/);
      expect(prompt.label).toBe("My@Test#Prompt!");
    });

    it("stores multi-line content correctly", async () => {
      const multilineContent = "Line 1\nLine 2\n\nLine 4";
      const prompt = await store.createPrompt("Multiline Prompt", multilineContent, "instructions");

      expect(prompt.content).toBe(multilineContent);

      const retrieved = await store.getPrompt(prompt.id);
      expect(retrieved!.content).toBe(multilineContent);
    });

    it("sets timestamps on creation", async () => {
      const before = Math.floor(Date.now() / 1000) - 1; // seconds, subtract 1 for safety
      const prompt = await store.createPrompt("Timestamped Prompt", "content", "instructions");
      const after = Math.floor(Date.now() / 1000) + 1; // seconds, add 1 for safety

      expect(prompt.updatedAt).toBeInstanceOf(Date);
      const timestamp = Math.floor(prompt.updatedAt.getTime() / 1000); // convert to seconds
      expect(timestamp).toBeGreaterThanOrEqual(before);
      expect(timestamp).toBeLessThanOrEqual(after);
    });

    it("persists created prompt to database", async () => {
      const prompt = await store.createPrompt("Persisted Prompt", "persistent content", "instructions");

      const retrieved = await store.getPrompt(prompt.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.label).toBe("Persisted Prompt");
      expect(retrieved!.content).toBe("persistent content");
    });
  });

  // ── deletePrompt ───────────────────────────────────────────────────────────

  describe("deletePrompt", () => {
    it("deletes a custom prompt successfully", async () => {
      const prompt = await store.createPrompt("To Delete", "content", "instructions");
      const id = prompt.id;

      await store.deletePrompt(id);

      const retrieved = await store.getPrompt(id);
      expect(retrieved).toBeNull();
    });

    it("rejects deletion of the built-in code system prompt", async () => {
      await expect(
        store.deletePrompt("system_generic_code")
      ).rejects.toThrow(/cannot delete|built-in/i);
    });

    it("rejects deletion of the built-in review instructions prompt", async () => {
      await expect(
        store.deletePrompt("instructions_review")
      ).rejects.toThrow(/cannot delete|built-in/i);
    });

    it("throws error when attempting to delete non-existent prompt", async () => {
      await expect(
        store.deletePrompt("does-not-exist")
      ).rejects.toThrow(/not found|does not exist|not exist/i);
    });

    it("allows re-creation after deletion of custom prompt", async () => {
      const prompt1 = await store.createPrompt("Reusable Name", "v1", "instructions");
      await store.deletePrompt(prompt1.id);

      const prompt2 = await store.createPrompt("Reusable Name", "v2", "instructions");
      expect(prompt2.label).toBe("Reusable Name");
      expect(prompt2.content).toBe("v2");
    });

    it("does not affect other prompts when one is deleted", async () => {
      const p1 = await store.createPrompt("Prompt 1", "content 1", "instructions");
      const p2 = await store.createPrompt("Prompt 2", "content 2", "instructions");

      await store.deletePrompt(p1.id);

      const allPrompts = await store.getPrompts();
      const p2Retrieved = allPrompts.find((p) => p.id === p2.id);
      expect(p2Retrieved).toBeDefined();
      expect(p2Retrieved!.content).toBe("content 2");
    });
  });

  // ── normalizePromptId ──────────────────────────────────────────────────────

  describe("generated prompt ids", () => {
    it("accepts spaces in the label", async () => {
      const prompt = await store.createPrompt("My Test Label", "content", "instructions");
      expect(prompt.id).toMatch(/^prompt-[0-9a-f-]{36}$/);
    });

    it("accepts uppercase labels", async () => {
      const prompt = await store.createPrompt("UPPERCASE LABEL", "content", "instructions");
      expect(prompt.label).toBe("UPPERCASE LABEL");
    });

    it("preserves mixed case labels", async () => {
      const prompt = await store.createPrompt("Mixed Case Label", "content", "instructions");
      expect(prompt.label).toBe("Mixed Case Label");
    });

    it("keeps long labels unchanged because ids are opaque UUIDs", async () => {
      const longLabel = "a".repeat(100);
      const prompt = await store.createPrompt(longLabel, "content", "instructions");
      expect(prompt.id).toMatch(/^prompt-[0-9a-f-]{36}$/);
      expect(prompt.label).toBe(longLabel);
    });

    it("preserves special characters in labels and keeps id format stable", async () => {
      const prompt = await store.createPrompt("Label@With#Special$Chars!", "content", "instructions");
      expect(prompt.id).toMatch(/^prompt-[0-9a-f-]{36}$/);
      expect(prompt.label).toBe("Label@With#Special$Chars!");
    });
  });
});
