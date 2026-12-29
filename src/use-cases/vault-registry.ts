import {
  UnknownVaultError,
  VaultAlreadyRegisteredError,
} from "../domain/errors/index.js";
import { VaultRegistration } from "../domain/value-objects/vault-registration.js";

export class VaultRegistry {
  private readonly vaults = new Map<string, VaultRegistration>();

  constructor(vaults: VaultRegistration[] = []) {
    for (const vault of vaults) {
      this.register(vault);
    }
  }

  register(registration: VaultRegistration): void {
    if (this.vaults.has(registration.name)) {
      throw new VaultAlreadyRegisteredError(registration.name);
    }
    this.vaults.set(registration.name, registration);
  }

  get(name: string): VaultRegistration {
    const registration = this.vaults.get(name);
    if (!registration) {
      throw new UnknownVaultError(name);
    }
    return registration;
  }

  list(): VaultRegistration[] {
    return [...this.vaults.values()];
  }
}
