import { useEffect, useMemo, useState } from "react";
import { registeredChatReferenceCardRegistrations } from "../../../config/chatReferenceCardRegistry";
import type { ChatMessage, ChatSearchResult, ChatThread, ChatThreadSummary } from "../../../types/orf";
import {
  extractChatTextReferenceIdsByNamespace,
  mergeChatTextReferences,
  type ChatTextReferenceSummary,
  type RegisteredChatReferenceCardRegistration,
} from "./chatReferenceCardProvider";

export { registeredChatReferenceCardRegistrations };

export type ChatTextReferencesSources = {
  revision: string;
  collectionResults: readonly ChatSearchResult[];
  messages: readonly ChatMessage[];
  searchResults: readonly ChatSearchResult[];
  thread: ChatThread | null;
  threadSummaries: readonly ChatThreadSummary[];
};

export function collectChatMessageBodies(sources: ChatTextReferencesSources): string[] {
  const bodies: string[] = [];
  for (const message of sources.messages) {
    if (message.body) bodies.push(message.body);
  }
  if (sources.thread) {
    if (sources.thread.rootMessage.body) bodies.push(sources.thread.rootMessage.body);
    for (const reply of sources.thread.replies) {
      if (reply.body) bodies.push(reply.body);
    }
  }
  for (const result of sources.searchResults) {
    if (result.message.body) bodies.push(result.message.body);
  }
  for (const result of sources.collectionResults) {
    if (result.message.body) bodies.push(result.message.body);
  }
  for (const summary of sources.threadSummaries) {
    if (summary.rootMessage.body) bodies.push(summary.rootMessage.body);
  }
  return bodies;
}

export function extractRegisteredChatTextReferenceIds(
  texts: readonly (string | null | undefined)[],
  registrations: readonly RegisteredChatReferenceCardRegistration[] = registeredChatReferenceCardRegistrations,
) {
  return extractChatTextReferenceIdsByNamespace(texts, registrations);
}

export async function fetchRegisteredChatTextReferences(
  namespace: string,
  ids: readonly string[],
  options: {
    registrations?: readonly RegisteredChatReferenceCardRegistration[];
    signal?: AbortSignal;
  } = {},
): Promise<readonly ChatTextReferenceSummary[]> {
  if (ids.length === 0) return [];
  const registrations = options.registrations ?? registeredChatReferenceCardRegistrations;
  const registration = registrations.find(
    (candidate) => candidate.provider.namespace === namespace && typeof candidate.fetchReferences === "function",
  );
  if (!registration?.fetchReferences) return [];
  return registration.fetchReferences(ids, { signal: options.signal });
}

type ReferenceGroups = Record<string, readonly ChatTextReferenceSummary[]>;
const emptyGroups: ReferenceGroups = {};

export function useChatTextReferences(
  sources: ChatTextReferencesSources,
  registrations: readonly RegisteredChatReferenceCardRegistration[] = registeredChatReferenceCardRegistrations,
): ChatTextReferenceSummary[] {
  const { revision } = sources;
  const [snapshot, setSnapshot] = useState<{ revision: string; groups: ReferenceGroups }>({ revision, groups: emptyGroups });
  const referencesByNamespace = snapshot.revision === revision ? snapshot.groups : emptyGroups;

  const visibleIdsByNamespace = useMemo(() => {
    const bodies = collectChatMessageBodies(sources);
    return extractRegisteredChatTextReferenceIds(bodies, registrations);
  }, [
    registrations,
    sources.collectionResults,
    sources.messages,
    sources.searchResults,
    sources.thread,
    sources.threadSummaries,
  ]);

  const visibleReferenceKey = useMemo(() => {
    const parts: string[] = [];
    for (const [namespace, ids] of Array.from(visibleIdsByNamespace.entries()).sort(([left], [right]) => left.localeCompare(right))) {
      parts.push(`${namespace}:${ids.join(",")}`);
    }
    return parts.join("\n");
  }, [visibleIdsByNamespace]);

  const knownIdsByNamespace = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const [namespace, items] of Object.entries(referencesByNamespace)) {
      map.set(namespace, new Set(items.map((item) => item.id)));
    }
    return map;
  }, [referencesByNamespace]);

  useEffect(() => {
    if (!visibleReferenceKey) return undefined;

    const missingRequests: Array<{ ids: string[]; namespace: string }> = [];
    for (const [namespace, ids] of visibleIdsByNamespace) {
      const knownIds = knownIdsByNamespace.get(namespace);
      const missingIds = knownIds ? ids.filter((id) => !knownIds.has(id)) : ids;
      if (missingIds.length > 0) {
        missingRequests.push({ ids: missingIds, namespace });
      }
    }
    if (missingRequests.length === 0) return undefined;

    let cancelled = false;
    const controller = new AbortController();

    for (const request of missingRequests) {
      void fetchRegisteredChatTextReferences(request.namespace, request.ids, {
        registrations,
        signal: controller.signal,
      })
        .then((fetched) => {
          if (cancelled || fetched.length === 0) return;
          setSnapshot((previous) => {
            const current = previous.revision === revision ? previous.groups : emptyGroups;
            return {
              revision,
              groups: {
                ...current,
                [request.namespace]: mergeChatTextReferences(current[request.namespace] ?? [], fetched),
              },
            };
          });
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [knownIdsByNamespace, registrations, revision, visibleIdsByNamespace, visibleReferenceKey]);

  return useMemo(
    () => mergeChatTextReferences(...Object.values(referencesByNamespace)),
    [referencesByNamespace],
  );
}
