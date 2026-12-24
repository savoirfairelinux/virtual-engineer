/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../../src/admin/ui/api.ts";
import { PromptHistory } from "../../../src/admin/ui/views/ConfigView/PromptHistory.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows a diff and the impact preview before allowing a confirmed rollback", async () => {
  const older = { version: 1, createdAt: "2026-01-01T00:00:00Z", source: "create", restoredFromVersion: null };
  const newer = { ...older, version: 2, source: "update" };
  const get = vi.spyOn(api, "get").mockImplementation(async (path) => path.endsWith("/versions")
    ? { versions: [newer, older] }
    : { version: path.endsWith("/1") ? { ...older, content: "unchanged\nold" } : { ...newer, content: "unchanged\ncurrent" } });
  const post = vi.spyOn(api, "post").mockResolvedValue({ version: 3 });
  const onRestored = vi.fn();
  render(<PromptHistory promptId="custom" canRollback onRestored={onRestored} />);

  expect((await screen.findByLabelText("Line-by-line diff")).textContent).toBe("  unchanged\n− current\n+ old");
  get.mockRejectedValueOnce(new Error("Offline"));
  fireEvent.click(screen.getByRole("button", { name: "Review rollback" }));
  expect(await screen.findByText(/Impact preview unavailable/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Confirm rollback" })).toBeNull();
  const impact = { kind: "prompt", agents: [], projectOverrides: [], effectiveProjects: [] };
  get.mockResolvedValueOnce({ impact });
  fireEvent.click(screen.getByRole("button", { name: "Review rollback" }));
  expect(await screen.findByRole("heading", { name: "Shared change impact" })).toBeTruthy();
  expect(screen.getByText(/subsequent runs/i)).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel rollback" }));
  expect(screen.queryByRole("button", { name: "Confirm rollback" })).toBeNull();
  get.mockResolvedValueOnce({ impact });
  fireEvent.click(screen.getByRole("button", { name: "Review rollback" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm rollback" }));
  await waitFor(() => expect(onRestored).toHaveBeenCalledOnce());
  expect(screen.getByText("Restored as version 3.")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/api/admin/prompts/custom/versions/1/rollback", { expectedVersion: 2, confirmed: true });
});

it("allows read-only comparison between older versions without exposing rollback", async () => {
  const first = { version: 1, createdAt: "2026-01-01T00:00:00Z", source: "create", restoredFromVersion: null };
  const second = { ...first, version: 2, source: "update" };
  const third = { ...second, version: 3 };
  vi.spyOn(api, "get").mockImplementation(async (path) => path.endsWith("/versions")
    ? { versions: [third, second, first] }
    : { version: path.endsWith("/1") ? { ...first, content: "first" } : { ...second, content: "second" } });
  render(<PromptHistory promptId="custom" canRollback={false} onRestored={vi.fn()} />);

  fireEvent.change(await screen.findByRole("combobox", { name: "Compare from" }), { target: { value: "1" } });
  expect((await screen.findByLabelText("Line-by-line diff")).textContent).toBe("− first\n+ second");
  expect(screen.queryByRole("button", { name: "Review rollback" })).toBeNull();
});
