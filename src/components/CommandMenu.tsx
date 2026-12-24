import { clsx } from "clsx";
import {
  BellRing,
  CheckSquare,
  Clock3,
  Compass,
  CornerDownLeft,
  Flag,
  Inbox,
  ListChecks,
  Loader2,
  Moon,
  Search,
  Sun,
  Target,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import {
  registeredWebModuleCommandSearches,
  type RegisteredWebModuleCommandItem,
} from "../config/webModuleRegistry";
import {
  applyAppearanceModeToDocument,
  cacheConfirmedAppearanceMode,
  readCachedAppearanceMode,
  type AppearanceMode,
} from "../features/appearance/appearanceMode";
import { AttentionDrawer } from "../features/attention/AttentionDrawer";
import {
  readLastWorkbenchLocation,
  readWorkbenchNavigationStack,
  useWorkbenchNavigation,
  workbenchHrefFromLocation,
} from "../features/workbench-navigation";
import { useDraggableFloating } from "../hooks/useDraggableFloating";
import { preloadRouteExperience } from "../routing/routePreload";
import { saveUserPreferences } from "../state/apiClient";
import {
  useAttentionRealtime,
  useAuthSession,
  useOrfDomainData,
  useUiFeedbackActions,
} from "../state/contexts";
import {
  dispatchPersonalPreferencesChanged,
  subscribePersonalPreferencesChanged,
} from "../utils/personalPreferences";
import {
  buildCommandPaletteSections,
  commandOptionDomId,
  commandTypeDisplayLabel,
  cycleActiveItemId,
  resolveActiveIndex,
  type CommandPaletteIconKind,
  type CommandPaletteItem,
} from "./commandMenuModel";
import {
  captureActiveElement,
  lockBodyScroll,
  trapFocusInContainer,
} from "./primitives/overlayUtils";

const mobileSheetMediaQuery = "(max-width: 640px)";

function readDocumentAppearanceMode(): AppearanceMode {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-orf-appearance");
    if (attr === "dark" || attr === "light") {
      return attr;
    }
  }
  return readCachedAppearanceMode();
}

function useIsCompactMobileSheet() {
  const [compact, setCompact] = useState(() => (
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(mobileSheetMediaQuery).matches
      : false
  ));

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const mediaQuery = window.matchMedia(mobileSheetMediaQuery);
    const update = () => setCompact(mediaQuery.matches);
    update();
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", update);
      return () => mediaQuery.removeEventListener("change", update);
    }
    mediaQuery.addListener(update);
    return () => mediaQuery.removeListener(update);
  }, []);

  return compact;
}

function renderItemIcon(item: CommandPaletteItem) {
  if (item.icon) {
    const CustomIcon = item.icon;
    return <CustomIcon className="orf-command-palette-icon-svg" aria-hidden="true" />;
  }
  return renderKindIcon(item.iconKind);
}

function renderKindIcon(kind: CommandPaletteIconKind) {
  switch (kind) {
    case "sun":
      return <Sun className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "moon":
      return <Moon className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "attention":
      return <BellRing className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "objective":
      return <Flag className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "metric":
      return <Target className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "task":
      return <CheckSquare className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "subtask":
      return <ListChecks className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "feedback":
      return <Inbox className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "recent":
      return <Clock3 className="orf-command-palette-icon-svg" aria-hidden="true" />;
    case "page":
    default:
      return <Compass className="orf-command-palette-icon-svg" aria-hidden="true" />;
  }
}

export function CommandMenu({ open, onClose }: { open: boolean; onClose: () => void }) {
  const location = useLocation();
  const workbenchNavigation = useWorkbenchNavigation();
  const { currentUser, logout, permissionRules } = useAuthSession();
  const { attentionState } = useAttentionRealtime();
  const { state } = useOrfDomainData();
  const { notify } = useUiFeedbackActions();
  const isCompactMobile = useIsCompactMobileSheet();

  const listboxId = useId();
  const dialogRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const onCloseRef = useRef(onClose);
  const navigationOriginRef = useRef<"keyboard" | "pointer">("keyboard");
  const lastKeyboardNavAtRef = useRef(0);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  onCloseRef.current = onClose;

  const [query, setQuery] = useState("");
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [webModuleCommandItems, setWebModuleCommandItems] = useState<RegisteredWebModuleCommandItem[]>([]);
  const [searchingWebModules, setSearchingWebModules] = useState(false);
  const [appearanceMode, setAppearanceMode] = useState<AppearanceMode>(readDocumentAppearanceMode);
  const [attentionDrawerOpen, setAttentionDrawerOpen] = useState(false);

  const drag = useDraggableFloating<HTMLElement>({
    disabled: !open || isCompactMobile,
    resetKey: open ? (isCompactMobile ? "mobile-open" : "desktop-open") : "closed",
  });

  const setDialogElement = useCallback(
    (node: HTMLElement | null) => {
      dialogRef.current = node;
      drag.ref.current = node;
    },
    [drag.ref],
  );

  const webModuleCommandSearches = useMemo(
    () => registeredWebModuleCommandSearches.filter((search) => (
      search.canSearch ? search.canSearch({ currentUser }) : true
    )),
    [currentUser],
  );

  useEffect(() => {
    if (!currentUser) {
      setAttentionDrawerOpen(false);
    }
  }, [currentUser]);

  // Reset transient palette state, capture trigger focus, lock body scroll, and restore focus on close.
  useEffect(() => {
    if (!open) return undefined;

    const returnFocusTo = captureActiveElement();
    const unlockScroll = lockBodyScroll();

    setQuery("");
    setActiveItemId(null);
    setWebModuleCommandItems([]);
    setSearchingWebModules(false);
    setAppearanceMode(readDocumentAppearanceMode());
    navigationOriginRef.current = "keyboard";
    lastPointerPosRef.current = null;

    inputRef.current?.focus({ preventScroll: true });
    const focusFrame = window.requestAnimationFrame(() => {
      if (inputRef.current && document.activeElement !== inputRef.current) {
        inputRef.current.focus({ preventScroll: true });
      }
    });

    const unsubscribePreferences = subscribePersonalPreferencesChanged(() => {
      setAppearanceMode(readDocumentAppearanceMode());
    });

    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      unsubscribePreferences();
      window.removeEventListener("keydown", handleGlobalKeyDown);
      unlockScroll();
      if (
        returnFocusTo
        && returnFocusTo !== document.body
        && returnFocusTo.isConnected
      ) {
        returnFocusTo.focus({ preventScroll: true });
      }
    };
  }, [open]);

  // Async module command search (e.g. feedback issues).
  useEffect(() => {
    const normalizedQuery = query.trim();
    const searches = webModuleCommandSearches.filter(
      (search) => normalizedQuery.length >= (search.minQueryLength ?? 2),
    );
    if (!open || searches.length === 0) {
      setWebModuleCommandItems([]);
      setSearchingWebModules(false);
      return undefined;
    }

    const controller = new AbortController();
    setSearchingWebModules(true);
    const timer = window.setTimeout(() => {
      void Promise.all(
        searches.map((search) => search.search(normalizedQuery, { limit: 8, signal: controller.signal })),
      )
        .then((results) => {
          if (!controller.signal.aborted) {
            setWebModuleCommandItems(results.flat());
            setSearchingWebModules(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setWebModuleCommandItems([]);
            setSearchingWebModules(false);
          }
        });
    }, 160);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, webModuleCommandSearches]);

  const currentHref = useMemo(() => workbenchHrefFromLocation(location), [location]);

  const { flatItems, groups } = useMemo(() => {
    if (!open) {
      return { flatItems: [], groups: [] };
    }
    const storedStack = readWorkbenchNavigationStack(currentUser?.id);
    const lastLocation = readLastWorkbenchLocation(currentUser?.id);
    return buildCommandPaletteSections({
      appearanceMode,
      attentionBody: attentionState.body,
      attentionCount: attentionState.count,
      currentHref,
      currentUser,
      lastLocation,
      permissionRules,
      query,
      state,
      storedStack,
      webModuleCommandItems,
      workbenchStack: workbenchNavigation.stack,
    });
  }, [
    appearanceMode,
    attentionState.body,
    attentionState.count,
    currentHref,
    currentUser,
    open,
    permissionRules,
    query,
    state,
    webModuleCommandItems,
    workbenchNavigation.stack,
  ]);

  const flatIndexByItemId = useMemo(
    () => new Map(flatItems.map((item, index) => [item.id, index] as const)),
    [flatItems],
  );

  const activeIndex = useMemo(
    () => resolveActiveIndex(flatItems, activeItemId),
    [activeItemId, flatItems],
  );

  const activeItem = activeIndex >= 0 ? flatItems[activeIndex] ?? null : null;
  const activeOptionDomId = activeIndex >= 0 ? commandOptionDomId(listboxId, activeIndex) : undefined;

  useLayoutEffect(() => {
    if (!open || !activeItem || navigationOriginRef.current !== "keyboard") {
      return;
    }
    if (activeIndex === 0 && listRef.current) {
      listRef.current.scrollTop = 0;
      return;
    }
    const activeNode = optionRefs.current.get(activeItem.id);
    activeNode?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, activeItem, open]);

  useEffect(() => {
    if (!open || !activeItem || activeItem.kind !== "navigate") {
      return;
    }
    void preloadRouteExperience(activeItem.path, { userId: currentUser?.id });
  }, [activeItem, currentUser?.id, open]);

  const handleToggleAppearance = useCallback(() => {
    const nextMode: AppearanceMode = appearanceMode === "dark" ? "light" : "dark";
    setAppearanceMode(nextMode);
    applyAppearanceModeToDocument(nextMode);
    if (currentUser?.id) {
      cacheConfirmedAppearanceMode(currentUser.id, nextMode);
    }
    onClose();
    void saveUserPreferences({ appearanceMode: nextMode })
      .then(() => {
        dispatchPersonalPreferencesChanged();
        notify(nextMode === "dark" ? "已切换为暗色外观" : "已切换为亮色外观");
      })
      .catch(() => {
        notify("外观切换同步失败，已保留当前预览状态。");
      });
  }, [appearanceMode, currentUser?.id, notify, onClose]);

  const executeItem = useCallback(
    (item: CommandPaletteItem) => {
      if (item.kind === "navigate") {
        workbenchNavigation.open(item.path, { source: "command" });
        onClose();
        return;
      }

      switch (item.action) {
        case "toggleAppearance":
          handleToggleAppearance();
          return;
        case "openAttention":
          onClose();
          setAttentionDrawerOpen(true);
          return;
        case "createObjective":
          workbenchNavigation.open("/tasks?create=objective", { source: "command" });
          onClose();
          return;
        case "logout":
          onClose();
          logout();
          return;
      }
    },
    [handleToggleAppearance, logout, onClose, workbenchNavigation],
  );

  const moveHighlight = useCallback(
    (delta: 1 | -1) => {
      const nextId = cycleActiveItemId(flatItems, activeItem?.id ?? activeItemId, delta);
      if (!nextId) return;
      navigationOriginRef.current = "keyboard";
      lastKeyboardNavAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
      setActiveItemId(nextId);
    },
    [activeItem?.id, activeItemId, flatItems],
  );

  const handleDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }

      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveHighlight(1);
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        moveHighlight(-1);
        return;
      }

      if (event.key === "Enter") {
        const target = event.target;
        if (target instanceof HTMLButtonElement) {
          return;
        }
        if (activeItem) {
          event.preventDefault();
          executeItem(activeItem);
        }
        return;
      }

      if (event.key === "Tab") {
        trapFocusInContainer(event, dialogRef.current);
      }
    },
    [activeItem, executeItem, moveHighlight],
  );

  const handleOptionPointerSync = useCallback((itemId: string, clientX?: number, clientY?: number) => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (clientX !== undefined && clientY !== undefined) {
      const previous = lastPointerPosRef.current;
      if (previous && previous.x === clientX && previous.y === clientY) {
        return;
      }
      lastPointerPosRef.current = { x: clientX, y: clientY };
    } else if (now - lastKeyboardNavAtRef.current < 80) {
      return;
    }
    navigationOriginRef.current = "pointer";
    setActiveItemId(itemId);
  }, []);

  const handleQueryChange = useCallback((nextValue: string) => {
    navigationOriginRef.current = "keyboard";
    setQuery(nextValue);
    setActiveItemId(null);
  }, []);

  const handleClearQuery = useCallback(() => {
    navigationOriginRef.current = "keyboard";
    setQuery("");
    setActiveItemId(null);
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const registerOptionRef = useCallback((itemId: string, node: HTMLButtonElement | null) => {
    if (node) {
      optionRefs.current.set(itemId, node);
    } else {
      optionRefs.current.delete(itemId);
    }
  }, []);

  const dialogPortal = open && typeof document !== "undefined"
    ? createPortal(
      <div
        className="orf-command-menu-backdrop orf-command-palette-backdrop"
        role="presentation"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) {
            onClose();
          }
        }}
      >
        <section
          ref={setDialogElement}
          style={isCompactMobile ? undefined : drag.style}
          role="dialog"
          aria-modal="true"
          aria-label="全局命令搜索"
          tabIndex={-1}
          className={clsx(
            "orf-card",
            !isCompactMobile && "orf-draggable-floating",
            "orf-command-menu-dialog",
            "orf-command-palette-dialog",
          )}
          onKeyDown={handleDialogKeyDown}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <span className="orf-command-palette-grabber" aria-hidden="true" />
          <div
            className={clsx(
              !isCompactMobile && "orf-drag-handle",
              "orf-command-menu-header",
              "orf-command-palette-header",
            )}
            {...(isCompactMobile ? {} : drag.handleProps)}
          >
            <Search className="orf-command-palette-search-icon" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={true}
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={activeOptionDomId}
              aria-label="搜索命令、页面、目标或反馈"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={query}
              onChange={(event) => handleQueryChange(event.target.value)}
              className="orf-text-primary orf-command-menu-input"
              placeholder="搜索页面、资源、目标、指标、任务、反馈"
            />
            {query.length > 0 && (
              <button
                type="button"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={handleClearQuery}
                className="orf-command-palette-clear"
              >
                <X className="orf-command-palette-clear-icon" aria-hidden="true" />
              </button>
            )}
            <kbd className="orf-command-palette-shortcut-pill" aria-hidden="true">Esc</kbd>
            <button
              type="button"
              aria-label="关闭搜索"
              title="关闭搜索 (Esc)"
              onClick={onClose}
              className="orf-text-muted orf-hover-text orf-command-menu-close"
            >
              <X className="orf-command-palette-close-icon" aria-hidden="true" />
            </button>
          </div>

          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label="命令与搜索结果"
            className="orf-command-menu-list orf-command-palette-list"
          >
            {groups.map((group) => {
              const groupHeadingId = `${listboxId}-group-${group.id}`;
              return (
                <div
                  key={group.id}
                  role="group"
                  aria-labelledby={groupHeadingId}
                  className="orf-command-palette-group"
                >
                  <div id={groupHeadingId} className="orf-command-palette-group-header">
                    <span className="orf-command-palette-group-title">{group.title}</span>
                    <span className="orf-command-palette-group-count" aria-hidden="true">
                      {group.items.length}
                    </span>
                  </div>
                  <div className="orf-command-palette-group-items">
                    {group.items.map((item) => {
                      const flatIndex = flatIndexByItemId.get(item.id) ?? -1;
                      const isActive = flatIndex === activeIndex;
                      const optionId = commandOptionDomId(listboxId, flatIndex);
                      return (
                        <button
                          key={item.id}
                          ref={(node) => registerOptionRef(item.id, node)}
                          id={optionId}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          data-active={isActive ? "true" : "false"}
                          data-tone={item.tone ?? "default"}
                          tabIndex={-1}
                          onMouseEnter={() => handleOptionPointerSync(item.id)}
                          onMouseMove={(event) => handleOptionPointerSync(item.id, event.clientX, event.clientY)}
                          onClick={() => executeItem(item)}
                          className={clsx(
                            "orf-command-menu-item",
                            "orf-command-palette-item",
                            isActive && "is-active",
                            item.tone === "danger" && "is-danger",
                          )}
                        >
                          <span className="orf-command-palette-item-main">
                            <span className="orf-command-palette-item-icon" aria-hidden="true">
                              {renderItemIcon(item)}
                            </span>
                            <span className="orf-command-palette-item-copy">
                              <span className="orf-text-primary orf-command-menu-item-label">
                                {item.label}
                              </span>
                              {item.subtitle && (
                                <span className="orf-command-palette-item-subtitle">
                                  {item.subtitle}
                                </span>
                              )}
                            </span>
                          </span>
                          <span className="orf-command-palette-item-trailing">
                            {item.badge && (
                              <span className="orf-command-palette-item-badge">{item.badge}</span>
                            )}
                            <span className="orf-text-muted orf-status-tag orf-command-menu-item-type">
                              {commandTypeDisplayLabel(item.type)}
                            </span>
                            <span className="orf-command-palette-item-enter" aria-hidden="true">
                              <CornerDownLeft className="orf-command-palette-enter-icon" />
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {searchingWebModules && (
              <div className="orf-command-palette-status" role="status" aria-live="polite">
                <Loader2 className="orf-command-palette-status-icon" aria-hidden="true" />
                <span>正在检索反馈记录...</span>
              </div>
            )}

            {flatItems.length === 0 && !searchingWebModules && (
              <div className="orf-text-muted orf-command-menu-empty orf-command-palette-empty" role="status" aria-live="polite">
                <span className="orf-command-palette-empty-icon" aria-hidden="true">
                  <Search className="orf-command-palette-empty-svg" />
                </span>
                <p className="orf-command-palette-empty-title">未找到匹配结果</p>
                <p className="orf-command-palette-empty-description">
                  没有匹配的页面、资源、目标、指标、任务或反馈。
                </p>
                {query.trim().length > 0 && (
                  <button
                    type="button"
                    className="orf-command-palette-empty-action"
                    onClick={handleClearQuery}
                  >
                    清空搜索条件
                  </button>
                )}
              </div>
            )}
          </div>

          <footer className="orf-command-palette-footer" aria-hidden="true">
            <div className="orf-command-palette-hints">
              <span className="orf-command-palette-hint">
                <kbd className="orf-command-palette-kbd">↑</kbd>
                <kbd className="orf-command-palette-kbd">↓</kbd>
                <span>选择</span>
              </span>
              <span className="orf-command-palette-hint">
                <kbd className="orf-command-palette-kbd">↵</kbd>
                <span>打开 / 执行</span>
              </span>
              <span className="orf-command-palette-hint">
                <kbd className="orf-command-palette-kbd">Esc</kbd>
                <span>关闭</span>
              </span>
            </div>
            <span className="orf-command-palette-summary">
              {searchingWebModules ? "检索中..." : `共 ${flatItems.length} 项`}
            </span>
          </footer>
        </section>
      </div>,
      document.body,
    )
    : null;

  return (
    <>
      {dialogPortal}
      <AttentionDrawer
        open={attentionDrawerOpen}
        onClose={() => setAttentionDrawerOpen(false)}
        side="right"
      />
    </>
  );
}
