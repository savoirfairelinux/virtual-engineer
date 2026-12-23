/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { McpServersSection } from "../../../src/admin/ui/views/ConfigView/McpServersSection.js";

const tracker = {
  id: "s1",
  name: "tracker",
  description: "",
  url: "https://tracker.example.com/mcp",
  headers: { Authorization: "********" },
  tools: [{ name: "search", access: "read", enabled: true }],
  codingAccess: "read",
  reviewAccess: "read",
  enabled: true,
  agentCount: 2,
};

function stubApi(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "/api/admin/mcp-servers" && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ servers: [tracker] }), { status: 200 });
    }
    return new Response(JSON.stringify({ server: tracker }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function bodyOf(fetchMock: ReturnType<typeof vi.fn>, method: string): Record<string, unknown> {
  const call = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === method).at(-1);
  return JSON.parse(String((call?.[1] as RequestInit).body)) as Record<string, unknown>;
}

describe("McpServersSection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lists servers and creates one with its tools and ceilings", async () => {
    const fetchMock = stubApi();
    render(<McpServersSection />);
    expect(await screen.findByText(/used by 2 agents/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /New MCP server/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "docs" } });
    fireEvent.change(screen.getByLabelText("URL"), { target: { value: "https://docs.example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: /Add tool/ }));
    fireEvent.change(screen.getByLabelText("Tool 1 name"), { target: { value: "publish" } });
    fireEvent.change(screen.getByLabelText("Tool 1 access"), { target: { value: "write" } });
    fireEvent.change(screen.getByLabelText("Coding agents"), { target: { value: "write" } });
    fireEvent.change(screen.getByLabelText("Review agents"), { target: { value: "none" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/admin/mcp-servers", expect.objectContaining({ method: "POST" })));
    expect(bodyOf(fetchMock, "POST")).toMatchObject({
      name: "docs",
      url: "https://docs.example.com/mcp",
      tools: [{ name: "publish", access: "write", enabled: true }],
      codingAccess: "write",
      reviewAccess: "none",
    });
  });

  it("sends a masked header back to keep it, and clears it when the URL changes", async () => {
    const fetchMock = stubApi();
    render(<McpServersSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit tracker" }));

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/admin/mcp-servers/s1", expect.objectContaining({ method: "PUT" })));
    expect(bodyOf(fetchMock, "PUT")).toMatchObject({ headers: { Authorization: "********" } });

    fireEvent.click(await screen.findByRole("button", { name: "Edit tracker" }));
    fireEvent.change(screen.getByLabelText("URL"), { target: { value: "https://new.example.com/mcp" } });
    expect((screen.getByLabelText("Header 1 value") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(
      ([path, init]) => String(path) === "/api/admin/mcp-servers/s1" && (init as RequestInit | undefined)?.method === "PUT",
    )).toHaveLength(2));
    expect(bodyOf(fetchMock, "PUT")["headers"]).toEqual({});
  });
});
