/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectTaskInstructions } from "../../../src/admin/ui/views/ConfigView/ProjectTaskInstructions.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("starts with effective text and reports save only after applying the replacement", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({
      instructions: { id: "prompt-1", label: "Shared", source: "agent", content: "Shared instructions\n" },
      revision: "revision-1", canCustomize: true, canReset: false,
    }))
    .mockResolvedValueOnce(Response.json({ code: "TASK_INSTRUCTIONS_STALE", message: "Instructions changed." }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const onChanged = vi.fn();
  render(<ProjectTaskInstructions projectId="project-1" onChanged={onChanged} />);
  fireEvent.click(screen.getByRole("button", { name: "Manage task instructions" }));
  fireEvent.click(await screen.findByRole("button", { name: "Customize for this project" }));
  const editor = screen.getByRole("textbox", { name: /Task instructions replacement/ });
  expect(editor).toHaveProperty("value", "Shared instructions\n");
  expect(screen.getByText(/replace.*entire/i)).toBeTruthy();
  fireEvent.change(editor, { target: { value: "Edited" } });
  fireEvent.click(screen.getByRole("button", { name: "Save replacement" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Instructions changed.");
  expect(editor).toHaveProperty("value", "Edited");
  expect(onChanged).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenLastCalledWith("/api/admin/projects/project-1/effective-configuration/task-instructions",
    expect.objectContaining({ method: "PUT", body: JSON.stringify({ action: "save", content: "Edited", revision: "revision-1" }) }));
});

it("keeps reset unapplied after declining active-task confirmation and refreshes only after success", async () => {
  const active = () => Response.json({
    code: "ACTIVE_TASKS_CONFIRMATION_REQUIRED",
    activeTasks: [{ taskId: "active-1", state: "AGENT_RUNNING" }],
  }, { status: 409 });
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({
      instructions: { id: "prompt-1", label: "Replacement", source: "project_override", content: "Local" },
      revision: "revision-1", canCustomize: true, canReset: true,
    }))
    .mockImplementationOnce(async () => active())
    .mockImplementationOnce(async () => active())
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  const confirm = vi.spyOn(window, "confirm")
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(true);
  const onChanged = vi.fn();
  render(<ProjectTaskInstructions projectId="project-1" onChanged={onChanged} />);
  fireEvent.click(screen.getByRole("button", { name: "Manage task instructions" }));
  fireEvent.click(await screen.findByRole("button", { name: "Reset to agent instructions" }));
  const reset = await screen.findByRole("button", { name: "Reset to agent instructions" });
  await waitFor(() => {
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(reset).toHaveProperty("disabled", false);
  });
  expect(onChanged).not.toHaveBeenCalled();
  fireEvent.click(reset);
  expect((await screen.findByRole("status")).textContent).toBe("Task instructions now come from the agent.");
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenLastCalledWith("/api/admin/projects/project-1/effective-configuration/task-instructions",
    expect.objectContaining({ method: "PUT", body: JSON.stringify({
      action: "reset", revision: "revision-1", confirmedActiveTaskIds: ["active-1"],
    }) }));
});
