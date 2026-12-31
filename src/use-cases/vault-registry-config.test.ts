import { describe, expect, it } from "vitest";
import { InvalidConfigError } from "../domain/errors/index.js";
import { buildVaultRegistryFromConfig } from "./vault-registry-config.js";

describe("buildVaultRegistryFromConfig", () => {
  it("builds a registry from a comma-separated VAULT_PATHS value", () => {
    const registry = buildVaultRegistryFromConfig({
      VAULT_PATHS:
        "ki-server=/data/tresore/ki-server,infra-n8n=/data/tresore/infra-n8n",
    });

    expect(registry.list().map((vault) => vault.name)).toEqual([
      "ki-server",
      "infra-n8n",
    ]);
  });

  it("returns an empty registry when VAULT_PATHS is unset", () => {
    const registry = buildVaultRegistryFromConfig({});
    expect(registry.list()).toEqual([]);
  });

  it("throws for malformed entries", () => {
    expect(() =>
      buildVaultRegistryFromConfig({ VAULT_PATHS: "/data/tresore/ki-server" }),
    ).toThrow(InvalidConfigError);
  });

  it("throws for duplicate vault names", () => {
    expect(() =>
      buildVaultRegistryFromConfig({
        VAULT_PATHS:
          "ki-server=/data/tresore/ki-server,ki-server=/data/tresore/other",
      }),
    ).toThrow(InvalidConfigError);
  });
});
