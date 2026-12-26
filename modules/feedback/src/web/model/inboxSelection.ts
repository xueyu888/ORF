type InboxRow = { readonly id: string };

export function inboxSelection(
  selectedId: string | null | undefined, previous: readonly InboxRow[], next: readonly InboxRow[],
): string | null | undefined {
  if (selectedId === null) return null; // Explicitly closed.
  if (selectedId === undefined || !next.length) return next[0]?.id;
  if (next.some(row => row.id === selectedId)) return selectedId;

  // Prefer neighbours from the last displayed order over newly arrived rows.
  const index = previous.findIndex(row => row.id === selectedId);
  if (index < 0) return next[0].id;
  const remaining = new Set(next.map(row => row.id));
  for (let distance = 1; distance < previous.length; distance++) {
    const after = previous[index + distance];
    if (after && remaining.has(after.id)) return after.id;
    const before = previous[index - distance];
    if (before && remaining.has(before.id)) return before.id;
  }
  return next[0].id;
}
