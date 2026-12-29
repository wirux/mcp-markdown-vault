import { describe, expect, it } from "vitest";
import {
  InvalidVaultNameError,
  VaultAlreadyRegisteredError,
  UnknownVaultError,
} from "../errors/index.js";
import { VaultRegistration } from "./vault-registration.js";
import { VaultRegistry } from "../../use-cases/vault-registry.js";

describe("VaultRegistration", () => {
  it("creates a registration with name, root, and description", () => {
    const registration = VaultRegistration.create(
      "ki-server",
      "/data/tresore/ki-server",
      "Knowledge base for AI server work",
    );

    expect(registration.name).toBe("ki-server");
    expect(registration.rootPath).toBe("/data/tresore/ki-server");
    expect(registration.description).toBe("Knowledge base for AI server work");
  });

  it("allows a registration without a description", () => {
    const registration = VaultRegistration.create(
      "infra-n8n",
      "/data/tresore/infra-n8n",
    );

    expect(registration.description).toBe("");
  });

  it("rejects invalid vault names", () => {
    expect(() => VaultRegistration.create("../evil", "/data/tresore/evil"))
      .toThrow(InvalidVaultNameError);
    expect(() => VaultRegistration.create("", "/data/tresore/empty"))
      .toThrow(InvalidVaultNameError);
    expect(() => VaultRegistration.create("Vault Name", "/data/tresore/vault"))
      .toThrow(InvalidVaultNameError);
  });
});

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
