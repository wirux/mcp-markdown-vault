import { describe, expect, it } from "vitest";
import {
  UnknownVaultError,
  VaultAlreadyRegisteredError,
} from "../domain/errors/index.js";
import { VaultRegistration } from "../domain/value-objects/vault-registration.js";
import { VaultRegistry } from "./vault-registry.js";

describe("VaultRegistry", () => {
  it("registers and resolves vaults by name", () => {
    const registry = new VaultRegistry();
    const kiServer = VaultRegistration.create(
      "ki-server",
      "/data/tresore/ki-server",
    );
    const infraN8n = VaultRegistration.create(
      "infra-n8n",
      "/data/tresore/infra-n8n",
    );

    registry.register(kiServer);
    registry.register(infraN8n);

    expect(registry.get("ki-server")).toBe(kiServer);
    expect(registry.list()).toEqual([kiServer, infraN8n]);
  });

  it("rejects duplicate vault names", () => {
    const registry = new VaultRegistry();
    registry.register(
      VaultRegistration.create("ki-server", "/data/tresore/ki-server"),
    );

    expect(() =>
      registry.register(
        VaultRegistration.create("ki-server", "/data/tresore/other"),
      ),
    ).toThrow(VaultAlreadyRegisteredError);
  });

  it("throws a domain error for unknown vaults", () => {
    const registry = new VaultRegistry();

    expect(() => registry.get("missing")).toThrow(UnknownVaultError);
  });
});
