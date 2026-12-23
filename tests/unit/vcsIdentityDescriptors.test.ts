import { describe, expect, it, vi } from "vitest";
import type { Integration } from "../../src/interfaces.js";
import { gerritDescriptor } from "../../src/plugins/descriptors/gerrit.js";
import { githubDescriptor } from "../../src/plugins/descriptors/github.js";
import { gitlabDescriptor } from "../../src/plugins/descriptors/gitlab.js";
import type { ProviderDescriptor } from "../../src/plugins/registry.js";
import { jsonResponse } from "./helpers/fixtures.js";

function createConnector(descriptor: ProviderDescriptor, config: Record<string, unknown>, repoKey: string) {
  const parsed = descriptor.configSchema.parse(config) as Record<string, unknown>;
  const integration: Integration = {
    id: `${descriptor.provider}-1`,
    provider: descriptor.provider,
    name: descriptor.name,
    configJson: JSON.stringify(config),
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  return descriptor.capabilities.source_control!.createVcsConnector!(parsed, integration, { repoKey });
}

describe("VCS identity integration configuration", () => {
  it.each([githubDescriptor, gitlabDescriptor])("exposes optional Git author overrides for $name", (descriptor) => {
    for (const key of ["gitAuthorName", "gitAuthorEmail"]) {
      expect(descriptor.requiredFields).toContainEqual(expect.objectContaining({ key, required: false, type: "text" }));
    }
  });

  it("does not inject an override for the missing GitHub email", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 8, login: "ve-bot", name: "Account Bot" }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const connector = createConnector(githubDescriptor, {
        mode: "github.com",
        authMode: "pat",
        token: "test-token",
        gitAuthorName: "Configured Bot",
      }, "owner/repo");
      await expect(connector.resolveCommitIdentity!())
        .resolves.toEqual({ name: "Configured Bot", email: "8+ve-bot@users.noreply.github.com" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves Gerrit author fields unset when they are not configured", () => {
    const parsed: unknown = gerritDescriptor.configSchema.parse({ sshHost: "gerrit.example.com", sshUser: "bot" });
    expect(parsed).not.toHaveProperty("gitAuthorName");
    expect(parsed).not.toHaveProperty("gitAuthorEmail");
  });

  it("keeps explicit GitLab identity and falls back when a field is blank", async () => {
    const connector = createConnector(gitlabDescriptor, {
      token: "test-token",
      gitAuthorName: "GitLab Bot",
      gitAuthorEmail: " ",
    }, "group/repo");
    await expect(connector.resolveCommitIdentity!())
      .resolves.toEqual({ name: "GitLab Bot", email: "ve@virtual-engineer.local" });
  });

  it.each(["Bad\0Bot", "Bad\nBot", "Bad\rBot"])("falls back when a configured identity contains %j", async (value) => {
    const connector = createConnector(gitlabDescriptor, {
      token: "test-token",
      gitAuthorName: value,
      gitAuthorEmail: `${value}@example.test`,
    }, "group/repo");
    await expect(connector.resolveCommitIdentity!())
      .resolves.toEqual({ name: "Virtual Engineer", email: "ve@virtual-engineer.local" });
  });
});
