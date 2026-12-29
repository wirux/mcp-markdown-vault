import {
  InvalidConfigError,
  VaultAlreadyRegisteredError,
} from "../domain/errors/index.js";
import { VaultRegistration } from "../domain/value-objects/vault-registration.js";
import { VaultRegistry } from "./vault-registry.js";

export function buildVaultRegistryFromConfig(
  env: NodeJS.ProcessEnv,
): VaultRegistry {
  const registry = new VaultRegistry();
  const value = env["VAULT_PATHS"];

  if (value === undefined || value.trim() === "") {
    return registry;
  }

  const entries = value.split(",");
  for (const entry of entries) {
    const separatorIndex = entry.indexOf("=");
    if (separatorIndex === -1) {
      throw new InvalidConfigError(
        `VAULT_PATHS entry "${entry}" must use the form name=/path/to/vault`,
      );
    }

    const name = entry.slice(0, separatorIndex).trim();
    const rootPath = entry.slice(separatorIndex + 1).trim();
    if (rootPath === "") {
      throw new InvalidConfigError(
        `VAULT_PATHS entry "${entry}" must include a vault path`,
      );
    }

    try {
      registry.register(VaultRegistration.create(name, rootPath));
    } catch (error) {
      if (error instanceof VaultAlreadyRegisteredError) {
        throw new InvalidConfigError(error.message, error);
      }
      throw error;
    }
  }

  return registry;
}
