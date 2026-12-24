import type { DriveContextType } from "@orf/contracts/types/orf";
import type {
  DriveContextProvider as ProtocolDriveContextProvider,
  DriveContextReference,
} from "@orf/module-protocol";

export type { DriveContextReference };
export type DriveContextProvider = ProtocolDriveContextProvider<DriveContextType>;

const providers = new Map<DriveContextType, DriveContextProvider>();

export function registerDriveContextProvider(provider: DriveContextProvider) {
  if (provider.protocolVersion !== 1) {
    throw new Error(`Unsupported drive context provider protocol for ${provider.type}.`);
  }
  if (providers.has(provider.type)) {
    throw new Error(`Drive context provider already registered: ${provider.type}.`);
  }
  providers.set(provider.type, provider);
}

export function requireDriveContextProvider(type: DriveContextType) {
  const provider = providers.get(type);
  if (!provider) {
    throw new Error(`Drive context provider is not registered: ${type}.`);
  }
  return provider;
}
