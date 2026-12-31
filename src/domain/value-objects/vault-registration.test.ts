import { describe, expect, it } from "vitest";
import { InvalidVaultNameError } from "../errors/index.js";
import { VaultRegistration } from "./vault-registration.js";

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
