type ReadModelInFlight = {
  invalidationVersion: number;
  loader: () => Promise<unknown>;
  options: ReadModelLoadOptions;
  promise: Promise<unknown>;
  slotVersion: number;
};

type ReadModelQueuedRefresh = {
  promise: Promise<unknown>;
};

type ReadModelEntry = {
  slotVersion: number;
  invalidationVersion: number;
  value?: unknown;
  updatedAt?: number;
  error?: unknown;
  inFlight?: ReadModelInFlight;
  queuedRefresh?: ReadModelQueuedRefresh;
};

const entries = new Map<string, ReadModelEntry>();
const inFlightRequests = new Map<string, Promise<unknown>>();
const listenersByKey = new Map<string, Set<() => void>>();

export type ReadModelLoadOptions = {
  force?: boolean;
  maxAgeMs?: number;
};

function hasReadModelListeners(key: string) {
  const listeners = listenersByKey.get(key);
  return Boolean(listeners && listeners.size > 0);
}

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

export function readModelError(key: string): unknown {
  return entries.get(key)?.error;
}

export function setReadModelSnapshot<T>(key: string, value: T) {
  const current = entries.get(key);
  entries.set(key, {
    error: undefined,
    invalidationVersion: 0,
    slotVersion: (current?.slotVersion ?? 0) + 1,
    updatedAt: Date.now(),
    value,
  });
  notifyReadModelListeners(key);
  return value;
}

export function invalidateReadModel(key: string) {
  const entry = entries.get(key);
  // Keep a stable slot and display value while advancing the invalidation generation so in-flight
  // responses are not silently orphaned and active subscribers can converge on fresh data.
  if (!entry) return;
  entry.invalidationVersion += 1;
  entry.updatedAt = undefined;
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
  const entry = entries.get(key) ?? {
    invalidationVersion: 0,
    slotVersion: 1,
  };
  if (!options.force && entry.updatedAt !== undefined && Date.now() - entry.updatedAt <= (options.maxAgeMs ?? 30_000)) {
    return Promise.resolve(entry.value as T);
  }
  if (entry.inFlight) {
    const inFlightIsStale = entry.inFlight.invalidationVersion !== entry.invalidationVersion;
    if (!options.force && !inFlightIsStale) {
      return entry.inFlight.promise as Promise<T>;
    }
    if (!entry.queuedRefresh) {
      const pending = entry.inFlight.promise;
      const expectedSlotVersion = entry.slotVersion;
      let queuedPromise!: Promise<unknown>;
      const refresh = () => {
        if (entry.queuedRefresh?.promise === queuedPromise) {
          entry.queuedRefresh = undefined;
        }
        if (entries.get(key) !== entry || entry.slotVersion !== expectedSlotVersion) {
          return pending;
        }
        return loadReadModel(key, loader, { ...options, force: true });
      };
      queuedPromise = pending.then(refresh, refresh);
      entry.queuedRefresh = { promise: queuedPromise };
    }
    return entry.queuedRefresh.promise as Promise<T>;
  }

  const requestSlotVersion = entry.slotVersion;
  const requestInvalidationVersion = entry.invalidationVersion;
  let request!: Promise<T>;

  const maybeSchedulePostInvalidationRefresh = () => {
    if (
      entries.get(key) !== entry
      || entry.slotVersion !== requestSlotVersion
      || entry.inFlight
      || entry.queuedRefresh
      || entry.invalidationVersion === requestInvalidationVersion
      || !hasReadModelListeners(key)
    ) {
      return;
    }
    // Retry errors are persisted on entry.error and emitted to subscribers inside loadReadModel;
    // attach a catch handler only so background retries do not surface unhandled rejections.
    void loadReadModel(key, loader, { ...options, force: true }).catch(() => undefined);
  };

  request = loader().then(
    (value) => {
      if (entries.get(key) === entry && entry.slotVersion === requestSlotVersion) {
        if (entry.inFlight?.promise === request) {
          entry.inFlight = undefined;
        }
        if (entry.invalidationVersion === requestInvalidationVersion) {
          entry.value = value;
          entry.updatedAt = Date.now();
          entry.error = undefined;
          notifyReadModelListeners(key);
        } else {
          maybeSchedulePostInvalidationRefresh();
        }
      }
      return value;
    },
    (error) => {
      if (entries.get(key) === entry && entry.slotVersion === requestSlotVersion) {
        if (entry.inFlight?.promise === request) {
          entry.inFlight = undefined;
        }
        if (entry.invalidationVersion === requestInvalidationVersion) {
          entry.error = error;
          notifyReadModelListeners(key);
        } else {
          maybeSchedulePostInvalidationRefresh();
        }
      }
      throw error;
    },
  );

  entry.inFlight = {
    invalidationVersion: requestInvalidationVersion,
    loader,
    options,
    promise: request,
    slotVersion: requestSlotVersion,
  };
  entries.set(key, entry);
  return request;
}
