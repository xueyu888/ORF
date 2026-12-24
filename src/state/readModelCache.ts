type ReadModelEntry = {
  value?: unknown;
  updatedAt?: number;
  request?: Promise<unknown>;
  queuedRefresh?: Promise<unknown>;
};

const entries = new Map<string, ReadModelEntry>();
const inFlightRequests = new Map<string, Promise<unknown>>();
const listenersByKey = new Map<string, Set<() => void>>();

export type ReadModelLoadOptions = {
  force?: boolean;
  maxAgeMs?: number;
};

function notifyReadModelListeners(key: string) {
  const listeners = listenersByKey.get(key);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function subscribeReadModel(key: string, listener: () => void): () => void {
  let listeners = listenersByKey.get(key);
  if (!listeners) {
    listeners = new Set();
    listenersByKey.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

export function readModelSnapshot<T>(key: string): T | undefined {
  return entries.get(key)?.value as T | undefined;
}

export function setReadModelSnapshot<T>(key: string, value: T) {
  entries.set(key, { value, updatedAt: Date.now() });
  notifyReadModelListeners(key);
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

export function removeReadModel(key: string) {
  const hadEntry = entries.delete(key);
  inFlightRequests.delete(key);
  if (hadEntry) {
    notifyReadModelListeners(key);
  }
}

export function removeReadModelPrefix(prefix: string) {
  const removedKeys: string[] = [];
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix)) {
      entries.delete(key);
      removedKeys.push(key);
    }
  }
  for (const key of [...inFlightRequests.keys()]) {
    if (key.startsWith(prefix)) {
      inFlightRequests.delete(key);
    }
  }
  for (const key of removedKeys) {
    notifyReadModelListeners(key);
  }
}

export function clearReadModelCache() {
  const previousKeys = [...entries.keys()];
  entries.clear();
  inFlightRequests.clear();
  for (const key of previousKeys) {
    notifyReadModelListeners(key);
  }
}

export function dedupeInFlightReadModel<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const existing = inFlightRequests.get(key);
  if (existing) {
    return existing as Promise<T>;
  }

  const request = loader().finally(() => {
    if (inFlightRequests.get(key) === request) {
      inFlightRequests.delete(key);
    }
  });
  inFlightRequests.set(key, request);
  return request;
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
      if (entries.get(key) === entry) {
        notifyReadModelListeners(key);
      }
      return value;
    })
    .finally(() => { entry.request = undefined; });
  entry.request = request;
  entries.set(key, entry);
  return request;
}
