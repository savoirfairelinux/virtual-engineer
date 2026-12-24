/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PromptFormModal } from "../../../src/admin/ui/views/ConfigView/PromptFormModal.js";

afterEach(() => vi.unstubAllGlobals());

it("requires explicit confirmation of a scoped preview before editing a shared prompt", async () => {
  const fetchMock = vi.fn(async (_path: string, init: RequestInit) => new Response(init.method === "GET"
    ? JSON.stringify({ impact: { kind: "prompt", agents: [], projectOverrides: [], effectiveProjects: [] } })
    : "{}"));
  vi.stubGlobal("fetch", fetchMock);
  const onSaved = vi.fn();
  render(<PromptFormModal prompt={{
    id: "shared", label: "Shared", content: "Old", updatedAt: "", promptType: "instructions",
  }} onClose={vi.fn()} onSaved={onSaved} />);
  fireEvent.change(screen.getByRole("textbox", { name: /Content/ }), { target: { value: "New" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  const back = await screen.findByRole("button", { name: "Back to changes" });
  expect(screen.getByText(/other uses may not be shown/i)).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/admin/prompts/shared/impact", expect.objectContaining({ method: "GET" }));
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(back);
  expect(screen.queryByRole("button", { name: "Confirm shared change" })).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByRole("textbox", { name: /Content/ }), { target: { value: "Revised" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm shared change" }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(fetchMock).toHaveBeenLastCalledWith("/api/admin/prompts/shared", expect.objectContaining({ method: "PUT", body: '{"content":"Revised"}' }));
});
