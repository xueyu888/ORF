import type { OrfReadModel, OrfReadModelInvalidation, OrfReadModelInvalidationReason } from "../../types/realtime";

type ReadModelInvalidationKeyOptions = {
  targetId?: string;
  excludeReasons?: OrfReadModelInvalidationReason[];
  includeReasons?: OrfReadModelInvalidationReason[];
};

// Keep unrelated traffic from evicting another model's refresh key. Settings
// consumers also inspect individual target ids, so retain their own history.
export function recordReadModelInvalidation(
  current: OrfReadModelInvalidation[],
  incoming: OrfReadModelInvalidation,
  currentUserId: string | null,
) {
  if (current.some((item) => item.id === incoming.id)) return current;
  const isSelfChange = (item: OrfReadModelInvalidation) =>
    item.reason === "user.changed" && item.target?.id === currentUserId;
  let settings = 0;
  return [incoming, ...current.filter((item) => {
    if (item.reason !== incoming.reason) return true;
    if (item.reason === "setting.changed") return ++settings < 64;
    if (isSelfChange(item) !== isSelfChange(incoming)) return true;
    return item.models.some((model) => !incoming.models.includes(model));
  })];
}

export function readModelInvalidationKey(
  invalidations: OrfReadModelInvalidation[],
  model: OrfReadModel,
  options: ReadModelInvalidationKeyOptions = {},
) {
  const excludeReasons = new Set(options.excludeReasons ?? []);
  const includeReasons = options.includeReasons ? new Set(options.includeReasons) : null;
  return invalidations
    .filter((invalidation) =>
      invalidation.models.includes(model) &&
      (!options.targetId || invalidation.target?.id === options.targetId) &&
      !excludeReasons.has(invalidation.reason) &&
      (!includeReasons || includeReasons.has(invalidation.reason))
    )
    .map((invalidation) => {
      const target = invalidation.target ? `${invalidation.target.type}:${invalidation.target.id}` : "all";
      return `${invalidation.id}:${invalidation.reason}:${target}:${invalidation.createdAt}`;
    })
    .join("|");
}
