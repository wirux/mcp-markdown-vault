import { InvalidVaultNameError } from "../errors/index.js";

const VAULT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export class VaultRegistration {
  private constructor(
    public readonly name: string,
    public readonly rootPath: string,
    public readonly description: string,
  ) {}

  static create(name: string, rootPath: string, description = ""): VaultRegistration {
    const cleanName = name.trim();
    if (!VAULT_NAME_PATTERN.test(cleanName)) {
      throw new InvalidVaultNameError(name);
    }

    return new VaultRegistration(cleanName, rootPath, description);
  }
}
