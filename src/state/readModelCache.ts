type ReadModelEntry = {
  value?: unknown;
  updatedAt?: number;
  request?: Promise<unknown>;
  queuedRefresh?: Promise<unknown>;
};

const entries = new Map<string, ReadModelEntry>();

export type ReadModelLoadOptions = {
  force?: boolean;
  maxAgeMs?: number;
};

export function readModelSnapshot<T>(key: string): T | undefined {
  return entries.get(key)?.value as T | undefined;
}

export function setReadModelSnapshot<T>(key: string, value: T) {
  entries.set(key, { value, updatedAt: Date.now() });
  return value;
}

export function invalidateReadModel(key: string) {
  const entry = entries.get(key);
  // Keep the display value. In-flight reads and queued refreshes belong to the retired entry.
  if (entry) entries.set(key, { value: entry.value });
}

export function invalidateReadModelPrefix(prefix: string) {
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) invalidateReadModel(key);
  }
}

export function clearReadModelCache() {
  entries.clear();
}

export function loadReadModel<T>(
  key: string,
  loader: () => Promise<T>,
  options: ReadModelLoadOptions = {},
): Promise<T> {
  const entry = entries.get(key) ?? {};
  if (!options.force && entry.updatedAt !== undefined && Date.now() - entry.updatedAt <= (options.maxAgeMs ?? 30_000)) {
    return Promise.resolve(entry.value as T);
  }
  if (entry.request) {
    if (!options.force) return entry.request as Promise<T>;
    if (!entry.queuedRefresh) {
      const pending = entry.request;
      const refresh = () => {
        entry.queuedRefresh = undefined;
        return entries.get(key) === entry ? loadReadModel(key, loader, options) : pending;
      };
      entry.queuedRefresh = pending.then(refresh, refresh);
    }
    return entry.queuedRefresh as Promise<T>;
  }

  const request = loader()
    .then((value) => {
      entry.value = value;
      entry.updatedAt = Date.now();
      return value;
    })
    .finally(() => { entry.request = undefined; });
  entry.request = request;
  entries.set(key, entry);
  return request;
}
