import {
  Ban,
  CalendarDays,
  Check,
  CircleDashed,
  Copy,
  Flag,
  GitBranch,
  Layers,
  Link2,
  Milestone,
  Plus,
  Tag,
  UserCheck,
  UserPlus,
  UserRound,
  X,
  type LucideIcon,
} from "lucide-react";
import { feedbackWebContribution, type IssueCommandActionId, type IssueCommandContextValue } from "../feedback/feedbackWebContribution";
import { canShowFrontend, canShowFrontendPath } from "../config/frontendVisibility";
import { quickActions, quickPages, type NavigationPageItem, type QuickActionId } from "../config/navigation";
import type { RegisteredWebModuleCommandItem } from "../config/webModuleRegistry";
import type { AppearanceMode } from "../features/appearance/appearanceMode";
import type { WorkbenchLocation, WorkbenchNavigationStack } from "../features/workbench-navigation";
import type { OrfProject, OrfUser } from "../types/orf";
import { breadcrumb, projectTab } from "./appShellBreadcrumb";

export type CommandPaletteGroupId = "issueContext" | "recent" | "pages" | "actions" | "feedback";

export type CommandPaletteIconKind =
  | "attention"
  | "feedback"
  | "moon"
  | "page"
  | "recent"
  | "sun";

type CommandPaletteItemBase = {
  readonly content?: RegisteredWebModuleCommandItem["content"];
  readonly serverMatch?: boolean;
  readonly badge?: string;
  readonly groupId: CommandPaletteGroupId;
  readonly icon?: LucideIcon;
  readonly iconKind: CommandPaletteIconKind;
  readonly id: string;
  readonly label: string;
  readonly searchText: string;
  readonly subtitle?: string;
  readonly tone?: "default" | "danger";
  readonly type: string;
};

export type CommandPaletteNavigateItem = CommandPaletteItemBase & {
  readonly kind: "navigate";
  readonly path: string;
};

export type CommandPaletteActionItem = CommandPaletteItemBase & {
  readonly action: QuickActionId;
  readonly kind: "action";
};

export type CommandPaletteIssueActionItem = CommandPaletteItemBase & {
  readonly issueAction: IssueCommandActionId;
  readonly kind: "issueAction";
};

export type CommandPaletteItem =
  | CommandPaletteNavigateItem
  | CommandPaletteActionItem
  | CommandPaletteIssueActionItem;

export type CommandPaletteGroup = {
  readonly id: CommandPaletteGroupId;
  readonly items: readonly CommandPaletteItem[];
  readonly title: string;
};

export type CommandPaletteSections = {
  readonly flatItems: readonly CommandPaletteItem[];
  readonly groups: readonly CommandPaletteGroup[];
};

export type BuildCommandPaletteInput = {
  readonly appearanceMode: AppearanceMode;
  readonly attentionBody?: string;
  readonly attentionCount: number;
  readonly currentHref: string | null;
  readonly currentUser: OrfUser | null;
  readonly issueContext?: IssueCommandContextValue | null;
  readonly lastLocation: WorkbenchLocation | null;
  readonly projects?: readonly Pick<OrfProject, "id" | "name">[];
  readonly query: string;
  readonly storedStack: WorkbenchNavigationStack;
  readonly webModuleCommandItems: readonly RegisteredWebModuleCommandItem[];
  readonly workbenchStack: WorkbenchNavigationStack;
};

const defaultRecentLimit = 5;

export function commandShortcut(key: string, shift = false) {
  const mac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
  return mac ? `⌘${shift ? "⇧" : ""}${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`;
}

const triageCommandIcons = {
  triageAccept: Check,
  triageAcceptAndAssign: UserPlus,
  triageDecline: X,
  triageDuplicate: Ban,
} as const;

// Menu order is independent of the order in which a view grants actions.
const issueCommandMeta: Record<
  IssueCommandActionId,
  {
    readonly badge?: string;
    readonly icon: LucideIcon;
    readonly keywords: string;
    readonly label: string;
  }
> = {
  ...(Object.fromEntries(
    feedbackWebContribution.triageCommands.map((command) => [
      command.action,
      {
        ...(command.key ? { badge: command.key } : {}),
        icon: triageCommandIcons[command.action],
        keywords: command.keywords,
        label: command.label,
      },
    ]),
  ) as Record<typeof feedbackWebContribution.triageCommands[number]["action"], {
    readonly badge?: string;
    readonly icon: LucideIcon;
    readonly keywords: string;
    readonly label: string;
  }>),
  assignToMe: {
    badge: "I",
    icon: UserCheck,
    keywords: "assign me self claim 认领 负责人 指派给我 接手",
    label: "指派给我",
  },
  stage: {
    badge: "S",
    icon: CircleDashed,
    keywords: "status stage state 状态 阶段 变更",
    label: "变更状态",
  },
  assignee: {
    badge: "A",
    icon: UserRound,
    keywords: "assignee owner 负责人 指派 分配",
    label: "指派负责人",
  },
  priority: {
    badge: "P",
    icon: Flag,
    keywords: "priority p0 p1 p2 p3 优先级 紧急",
    label: "设置优先级",
  },
  labels: {
    badge: "L",
    icon: Tag,
    keywords: "label tag 标签 分类",
    label: "设置标签",
  },
  project: {
    icon: Layers,
    keywords: "project 项目 归属",
    label: "设置项目",
  },
  milestone: {
    icon: Milestone,
    keywords: "milestone 里程碑",
    label: "设置里程碑",
  },
  startDate: { icon: CalendarDays, keywords: "start date 日期", label: "设置开始时间" },
  closedAt: { icon: CalendarDays, keywords: "closed completed date 日期", label: "校准完成时间" },
  dueDate: {
    icon: CalendarDays,
    keywords: "due date deadline 截止日期 日期",
    label: "设置预期时间",
  },
  copyBranch: {
    badge: commandShortcut(".", true),
    icon: GitBranch,
    keywords: "git branch checkout 分支 复制分支名",
    label: "复制 Git 分支名",
  },
  copyKey: {
    badge: commandShortcut("C", true),
    icon: Copy,
    keywords: "copy key id 编号 复制编号",
    label: "复制问题编号",
  },
  copyLink: {
    icon: Link2,
    keywords: "copy link url 链接 复制链接",
    label: "复制问题链接",
  },
  addSubIssue: {
    icon: Plus,
    keywords: "sub issue child sub-issue 子问题 新建子问题",
    label: "添加子问题",
  },
};

const groupTitles: Record<CommandPaletteGroupId, string> = {
  issueContext: "当前问题",
  recent: "最近访问",
  pages: "页面导航",
  actions: "快捷操作",
  feedback: "问题 · 项目 · 频道 · 资源",
};

const quickPagesByPath = new Map<string, NavigationPageItem>(
  quickPages.flatMap((page) => (
    page.path === "/resources"
      ? [[page.path, page], ["/drive", page]]
      : [[page.path, page]]
  )),
);

const commandTypeLabel: Record<string, string> = { Action: "动作", Feedback: "问题", Page: "页面" };

export function commandTypeDisplayLabel(type: string) {
  return commandTypeLabel[type] ?? (type === "Recent" ? "最近" : type);
}

export function commandOptionDomId(listboxId: string, index: number) {
  return `${listboxId}-opt-${index}`;
}

export function resolveActiveIndex(
  flatItems: readonly CommandPaletteItem[],
  activeItemId: string | null,
): number {
  if (flatItems.length === 0) return -1;
  if (!activeItemId) return 0;
  const matched = flatItems.findIndex((item) => item.id === activeItemId);
  return matched >= 0 ? matched : 0;
}

export function cycleActiveItemId(
  flatItems: readonly CommandPaletteItem[],
  activeItemId: string | null,
  delta: 1 | -1,
): string | null {
  if (flatItems.length === 0) return null;
  const currentIndex = resolveActiveIndex(flatItems, activeItemId);
  const nextIndex = (currentIndex + delta + flatItems.length) % flatItems.length;
  return flatItems[nextIndex]?.id ?? null;
}

export function buildCommandPaletteSections(input: BuildCommandPaletteInput): CommandPaletteSections {
  const normalizedQuery = normalizeQuery(input.query);
  const issueContextCandidates = buildIssueContextCommandItems(input.issueContext);
  const recentCandidates = buildRecentCommandItems(input);

  const pageCandidates = buildPageCommandItems(input.currentUser);
  const actionCandidates = buildActionCommandItems(input);
  const feedbackCandidates = buildFeedbackCommandItems(input.webModuleCommandItems);

  const issueContextItems = filterAndRankItems(issueContextCandidates, normalizedQuery);
  const recentItems = filterAndRankItems(recentCandidates, normalizedQuery, defaultRecentLimit);
  const pageItems = filterAndRankItems(pageCandidates, normalizedQuery);
  const actionItems = filterAndRankItems(actionCandidates, normalizedQuery);
  const feedbackItems = filterAndRankItems(feedbackCandidates, normalizedQuery);

  const groupEntries: Array<{
    id: CommandPaletteGroupId;
    items: readonly CommandPaletteItem[];
    title: string;
  }> = [
    {
      id: "issueContext",
      items: issueContextItems,
      title: input.issueContext?.label || groupTitles.issueContext,
    },
    { id: "feedback", items: feedbackItems, title: groupTitles.feedback },
    { id: "recent", items: recentItems, title: groupTitles.recent },
    { id: "pages", items: pageItems, title: groupTitles.pages },
    { id: "actions", items: actionItems, title: groupTitles.actions },
  ];

  const groups: CommandPaletteGroup[] = groupEntries
    .filter((entry) => entry.items.length > 0)
    .map((entry) => ({
      id: entry.id,
      items: entry.items,
      title: entry.title,
    }));

  const flatItems = groups.flatMap((group) => group.items);
  return { flatItems, groups };
}

function buildIssueContextCommandItems(
  issueContext: IssueCommandContextValue | null | undefined,
): CommandPaletteIssueActionItem[] {
  if (!issueContext || issueContext.availableActions.length === 0) {
    return [];
  }
  const available = new Set(issueContext.availableActions);
  const items: CommandPaletteIssueActionItem[] = [];
  for (const action of Object.keys(issueCommandMeta) as IssueCommandActionId[]) {
    if (!available.has(action)) continue;
    const meta = issueCommandMeta[action];
    items.push({
      badge: meta.badge,
      groupId: "issueContext",
      icon: meta.icon,
      iconKind: "feedback",
      id: `issueContext:${issueContext.id}:${action}`,
      issueAction: action,
      kind: "issueAction",
      label: meta.label,
      searchText: `${meta.label} ${meta.keywords}`,
      type: "Action",
    });
  }
  return items;
}

function buildRecentCommandItems({
  currentHref,
  currentUser,
  lastLocation,
  projects,
  storedStack,
  workbenchStack,
}: BuildCommandPaletteInput): CommandPaletteNavigateItem[] {
  const rawLocations: WorkbenchLocation[] = [
    ...[...workbenchStack.back].reverse(),
    ...workbenchStack.forward,
    ...[...storedStack.back].reverse(),
    ...storedStack.forward,
    ...(storedStack.current ? [storedStack.current] : []),
    ...(lastLocation ? [lastLocation] : []),
  ];

  const dedupedByHref = new Map<string, { location: WorkbenchLocation; order: number }>();
  for (const location of rawLocations) {
    if (!location?.href || location.href === currentHref) continue;
    const existing = dedupedByHref.get(location.href);
    if (!existing) {
      dedupedByHref.set(location.href, { location, order: dedupedByHref.size });
      continue;
    }
    if (location.capturedAt > existing.location.capturedAt) {
      dedupedByHref.set(location.href, { location, order: existing.order });
    }
  }

  const orderedLocations = [...dedupedByHref.values()]
    .sort((left, right) => {
      if (left.location.capturedAt !== right.location.capturedAt) {
        return right.location.capturedAt.localeCompare(left.location.capturedAt);
      }
      return left.order - right.order;
    })
    .map((entry) => entry.location);

  const items: CommandPaletteNavigateItem[] = [];
  for (const location of orderedLocations) {
    if (location.routeKey === "archive") continue;
    const resolved = resolveRecentLocationItem(location, currentUser, projects);
    if (resolved) {
      items.push(resolved);
    }
  }
  return items;
}

function resolveRecentLocationItem(
  location: WorkbenchLocation,
  currentUser: OrfUser | null,
  projects: BuildCommandPaletteInput["projects"],
): CommandPaletteNavigateItem | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(location.href, "http://orf.local");
  } catch {
    return null;
  }

  const pathname = normalizePathname(parsedUrl.pathname);
  if (!canShowFrontendPath(currentUser, pathname)) {
    return null;
  }
  if (pathname === "/settings" && !canShowFrontend(currentUser, "nav.personalSettings")) {
    return null;
  }

  if (pathname === "/chat/system/personalNotifications") {
    return {
      groupId: "recent",
      iconKind: "attention",
      id: `recent:${location.href}`,
      kind: "navigate",
      label: "系统通知",
      path: location.href,
      searchText: `系统通知 通知 待我处理 聊天 ${location.href} 最近访问`,
      subtitle: "聊天 · 系统消息",
      type: "Recent",
    };
  }

  const matchedPage = quickPagesByPath.get(pathname);
  if (matchedPage && !parsedUrl.search && !parsedUrl.hash) {
    return {
      groupId: "recent",
      icon: matchedPage.icon,
      iconKind: "recent",
      id: `recent:${location.href}`,
      kind: "navigate",
      label: matchedPage.label,
      path: location.href,
      searchText: [
        matchedPage.label,
        matchedPage.description ?? "",
        ...(matchedPage.keywords ?? []),
        location.href,
        "最近访问",
      ].join(" "),
      subtitle: matchedPage.description ?? pathname,
      type: "Recent",
    };
  }

  const project = location.routeKey === "projects" && projects?.find(item =>
    pathname === `/projects/${encodeURIComponent(item.id)}`);
  const fallbackBreadcrumb = project ? `${project.name} / ${projectTab(parsedUrl.searchParams).label}` : breadcrumb(pathname);
  const customTitle = location.title?.trim();
  const label = customTitle && customTitle !== "ORF Flow" && fallbackBreadcrumb === pathname
    ? customTitle
    : fallbackBreadcrumb;
  const pageRoot = findRootPageForPathname(pathname);
  return {
    groupId: "recent",
    icon: pageRoot?.icon,
    iconKind: "recent",
    id: `recent:${location.href}`,
    kind: "navigate",
    label,
    path: location.href,
    searchText: [
      label,
      pageRoot?.label ?? "",
      ...(pageRoot?.keywords ?? []),
      location.href,
      "最近访问",
    ].join(" "),
    subtitle: location.href,
    type: "Recent",
  };
}

function buildPageCommandItems(currentUser: OrfUser | null): CommandPaletteNavigateItem[] {
  return quickPages
    .filter((page) => {
      if (!canShowFrontendPath(currentUser, page.path)) return false;
      if (page.visibilityKey && !canShowFrontend(currentUser, page.visibilityKey)) return false;
      return true;
    })
    .map((page) => ({
      groupId: "pages",
      badge: page.chord ? "G " + page.chord.toUpperCase() : undefined,
      icon: page.icon,
      iconKind: "page",
      id: `page:${page.path}`,
      kind: "navigate",
      label: page.label,
      path: page.path,
      searchText: [
        page.label,
        page.path,
        page.description ?? "",
        ...(page.keywords ?? []),
      ].join(" "),
      subtitle: page.description,
      type: "Page",
    }));
}

function buildActionCommandItems({
  appearanceMode,
  attentionBody,
  attentionCount,
}: Pick<BuildCommandPaletteInput, "appearanceMode" | "attentionBody" | "attentionCount">): CommandPaletteActionItem[] {
  const attentionBadge = attentionCount > 0 ? (attentionCount > 99 ? "99+" : `${attentionCount} 条`) : undefined;
  return quickActions.map((item) => {
    if (item.action === "toggleAppearance") {
      const isDark = appearanceMode === "dark";
      return {
        action: item.action,
        badge: isDark ? "当前暗色" : "当前亮色",
        groupId: "actions",
        iconKind: isDark ? "sun" : "moon",
        id: `action:${item.action}`,
        kind: "action",
        label: item.label,
        searchText: [
          item.label,
          isDark ? "切换到亮色外观" : "切换到暗色外观",
          item.description,
          ...(item.keywords ?? []),
        ].join(" "),
        subtitle: isDark ? "当前暗色外观，回车切换为亮色" : "当前亮色外观，回车切换为暗色",
        tone: item.tone,
        type: "Action",
      };
    }

    if (item.action === "openAttention") {
      return {
        action: item.action,
        badge: attentionBadge,
        groupId: "actions",
        icon: item.icon,
        iconKind: "attention",
        id: `action:${item.action}`,
        kind: "action",
        label: item.label,
        searchText: [
          item.label,
          item.description,
          attentionBody ?? "",
          ...(item.keywords ?? []),
        ].join(" "),
        subtitle: attentionCount > 0
          ? (attentionBody || `当前有 ${attentionCount} 条待关注提醒`)
          : item.description,
        tone: item.tone,
        type: "Action",
      };
    }

    return {
      action: item.action,
      badge: item.shortcut?.toUpperCase(),
      groupId: "actions",
      icon: item.icon,
      iconKind: "page",
      id: `action:${item.action}`,
      kind: "action",
      label: item.label,
      searchText: [item.label, item.description, ...(item.keywords ?? [])].join(" "),
      subtitle: item.description,
      tone: item.tone,
      type: "Action",
    };
  });
}

function buildFeedbackCommandItems(
  webModuleCommandItems: readonly RegisteredWebModuleCommandItem[],
): CommandPaletteNavigateItem[] {
  return webModuleCommandItems.map((item, index) => ({
    content: item.content, serverMatch: item.serverMatch,
    groupId: "feedback",
    iconKind: "feedback",
    id: `feedback:${item.path}:${index}`,
    kind: "navigate",
    label: item.label,
    path: item.path,
    searchText: `${item.label} ${item.searchText} ${item.type}${item.type === "问题" ? " 反馈" : ""}`,
    subtitle: item.path,
    type: item.type,
  }));
}

function filterAndRankItems<T extends CommandPaletteItem>(
  items: readonly T[],
  normalizedQuery: string,
  limit?: number,
): T[] {
  if (!normalizedQuery) {
    return limit === undefined ? [...items] : items.slice(0, limit);
  }

  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  const scored: Array<{ index: number; item: T; score: number }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const score = matchCommandScore(item, normalizedQuery, tokens);
    if (item.serverMatch || score > 0) {
      scored.push({ index, item, score });
    }
  }

  scored.sort((left, right) => (
    left.score !== right.score ? right.score - left.score : left.index - right.index
  ));

  const ranked = scored.map((entry) => entry.item);
  return limit === undefined ? ranked : ranked.slice(0, limit);
}

function matchCommandScore(
  item: CommandPaletteItem,
  normalizedQuery: string,
  tokens: readonly string[],
): number {
  const label = item.label.toLowerCase();
  const typeLabel = commandTypeDisplayLabel(item.type).toLowerCase();
  const haystack = `${label} ${(item.subtitle ?? "").toLowerCase()} ${item.searchText.toLowerCase()} ${typeLabel} ${item.type.toLowerCase()}`;

  if (label === normalizedQuery) return 400;
  if (label.startsWith(normalizedQuery)) return 300;
  if (label.includes(normalizedQuery)) return 220;
  if (haystack.includes(normalizedQuery)) return 140;
  if (tokens.length > 1 && tokens.every((token) => haystack.includes(token))) return 80;
  return 0;
}

function normalizeQuery(query: string) {
  return query.trim().toLowerCase();
}

function normalizePathname(pathname: string) {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.replace(/\/+$/, "");
  }
  return pathname;
}

function findRootPageForPathname(pathname: string): NavigationPageItem | undefined {
  const exact = quickPagesByPath.get(pathname);
  if (exact) return exact;
  return quickPages.find((page) => pathname.startsWith(`${page.path}/`));
}
