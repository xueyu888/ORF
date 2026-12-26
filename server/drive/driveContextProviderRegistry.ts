import type { driveContextTypeEnum } from "../db/schema";
import type { DriveContextType } from "@orf/contracts/types/orf";
import type {
  DriveContextProvider as ProtocolDriveContextProvider,
  DriveContextReference,
} from "@orf/module-protocol";

export type { DriveContextReference };
export type DriveContextProvider = ProtocolDriveContextProvider<DriveContextType>;

const providers = new Map<DriveContextType, DriveContextProvider>();
const referenceBatchSize = 100;

export function registerDriveContextProvider(provider: DriveContextProvider) {
  if (provider.protocolVersion !== 1) {
    throw new Error(`Unsupported drive context provider protocol for ${provider.type}.`);
  }
  if (providers.has(provider.type)) {
    throw new Error(`Drive context provider already registered: ${provider.type}.`);
  }
  providers.set(provider.type, provider);
}

export function driveContextProviderTypes() {
  return [...providers.keys()];
}

export type DriveContextKey = { contextType: typeof driveContextTypeEnum.enumValues[number]; contextId: string };

export async function resolveDriveContextTitles(
  storageScopeId: string,
  contexts: readonly DriveContextKey[],
  types = driveContextProviderTypes(),
  query?: string,
) {
  const titles = new Map<DriveContextType, Map<string, string>>();
  for (const type of types) {
    const ids = [...new Set(contexts.filter((item) => item.contextType === type).map((item) => item.contextId))];
    if (!ids.length) continue;
    const provider = providers.get(type);
    if (!provider) throw new Error(`Drive context provider is not registered: ${type}.`);
    const byId = new Map<string, string>();
    for (let offset = 0; offset < ids.length; offset += referenceBatchSize) {
      const contextIds = ids.slice(offset, offset + referenceBatchSize);
      const references = query
        ? await provider.searchReferences({ contextIds, limit: contextIds.length, query, storageScopeId })
        : await provider.getReferences({ contextIds, storageScopeId });
      for (const item of references) byId.set(item.id, item.title);
    }
    if (byId.size) titles.set(type, byId);
  }
  return titles;
}
