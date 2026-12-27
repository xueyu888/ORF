import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import {
  createWorkbenchLocation,
  goBackInWorkbenchStack,
  goForwardInWorkbenchStack,
  syncWorkbenchStackWithRouter,
  updateCurrentWorkbenchViewport,
  workbenchHrefFromLocation,
  type WorkbenchLocation,
  type WorkbenchNavigationSource,
  type WorkbenchNavigationStack,
  type WorkbenchViewportPosition,
} from "./workbenchNavigationModel";
import {
  readWorkbenchNavigationStack,
  writeWorkbenchNavigationStack,
} from "./workbenchNavigationStore";

type PageViewport = { target: Window | HTMLElement; content: Element };

type WorkbenchNavigationContextValue = {
  canGoBack: boolean;
  canGoForward: boolean;
  current: WorkbenchLocation | null;
  goBack: () => void;
  goForward: () => void;
  open: (href: string, options?: { replace?: boolean; source?: WorkbenchNavigationSource }) => void;
  replace: (href: string, options?: { source?: WorkbenchNavigationSource }) => void;
  stack: WorkbenchNavigationStack;
  registerPageViewport: (viewport: PageViewport | null) => void;
  updateCurrentViewport: (viewport: Pick<WorkbenchViewportPosition, "anchorId">) => void;
};

const WorkbenchNavigationContext = createContext<WorkbenchNavigationContextValue | null>(null);

export function WorkbenchNavigationProvider({
  children,
  currentUserId,
}: {
  children: ReactNode;
  currentUserId?: string | null;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const href = workbenchHrefFromLocation(location);
  const [stack, setStack] = useState(() => initialWorkbenchStack(currentUserId, href));
  const stackRef = useRef(stack);
  const hrefRef = useRef(href);
  const currentUserIdRef = useRef(currentUserId);
  const pendingSourceRef = useRef<WorkbenchNavigationSource | null>(null);
  const viewportRef = useRef<PageViewport | null>(null);
  const restoringRef = useRef(false);
  const [viewportVersion, setViewportVersion] = useState(0);

  const registerPageViewport = useCallback((viewport: PageViewport | null) => {
    if (viewportRef.current?.target === viewport?.target) return;
    viewportRef.current = viewport;
    setViewportVersion(version => version + 1);
  }, []);

  const commitStack = useCallback((nextStack: WorkbenchNavigationStack) => {
    stackRef.current = nextStack;
    setStack(nextStack);
    writeWorkbenchNavigationStack(currentUserIdRef.current, nextStack);
  }, []);

  // Retain the last sample before a POP or a breakpoint change can collapse the old scroll box.
  const sampleViewport = useCallback(() => {
    const target = viewportRef.current?.target;
    const current = stackRef.current.current;
    if (!target || !current || current.href !== hrefRef.current || restoringRef.current) return;
    const scrollTop = readPageTop(target);
    if ((current.viewport?.scrollTop ?? 0) !== scrollTop) {
      stackRef.current = updateCurrentWorkbenchViewport(stackRef.current, {
        ...current.viewport, containerId: "page", scrollTop,
      });
    }
  }, []);

  const flushViewportCapture = useCallback(() => {
    sampleViewport();
    commitStack(stackRef.current);
  }, [commitStack, sampleViewport]);

  const updateCurrentViewport = useCallback(({ anchorId }: Pick<WorkbenchViewportPosition, "anchorId">) => {
    sampleViewport();
    commitStack(updateCurrentWorkbenchViewport(stackRef.current, {
      containerId: "page", scrollTop: stackRef.current.current?.viewport?.scrollTop ?? 0, anchorId,
    }));
  }, [commitStack, sampleViewport]);

  useLayoutEffect(() => {
    hrefRef.current = href;
    if (currentUserIdRef.current !== currentUserId) {
      currentUserIdRef.current = currentUserId;
      commitStack(initialWorkbenchStack(currentUserId, href));
      return;
    }
    if (!currentUserId) return;
    const locationRecord = createWorkbenchLocation({
      href,
      source: pendingSourceRef.current ?? sourceFromNavigationType(navigationType),
      title: document.title,
    });
    pendingSourceRef.current = null;
    if (locationRecord) commitStack(syncWorkbenchStackWithRouter(stackRef.current, locationRecord, navigationType));
  }, [commitStack, currentUserId, href, navigationType]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const { target, content } = viewport;
    const top = stackRef.current.current?.viewport?.scrollTop ?? 0;
    const controller = new AbortController();
    const observer = new ResizeObserver(restore);
    function finish() {
      observer.disconnect();
      controller.abort();
      restoringRef.current = false;
    }
    function restore() {
      target.scrollTo({ behavior: "instant", top });
      if (Math.abs(readPageTop(target) - top) < 1) finish();
    }
    function interrupt() {
      finish();
      flushViewportCapture();
    }
    restoringRef.current = true;
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      window.addEventListener(event, interrupt, { passive: true, signal: controller.signal });
    }
    // A lazy page grows inside a fixed viewport. Observe the flow, not the scroll box.
    observer.observe(content);
    restore();
    return finish;
  }, [currentUserId, flushViewportCapture, href, viewportVersion]);

  useEffect(() => {
    const previous = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    return () => {
      window.history.scrollRestoration = previous;
    };
  }, []);

  useLayoutEffect(() => {
    const target = viewportRef.current?.target;
    if (!target) return;
    let timer: number | undefined;
    const capture = () => {
      sampleViewport();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => commitStack(stackRef.current), 250);
    };
    target.addEventListener("scroll", capture, { passive: true });
    window.addEventListener("pagehide", flushViewportCapture);
    return () => {
      target.removeEventListener("scroll", capture);
      window.removeEventListener("pagehide", flushViewportCapture);
      window.clearTimeout(timer);
    };
  }, [commitStack, flushViewportCapture, sampleViewport, viewportVersion]);

  const open = useCallback((targetHref: string, options: { replace?: boolean; source?: WorkbenchNavigationSource } = {}) => {
    const target = createWorkbenchLocation({ href: targetHref, source: options.source ?? "user" });
    if (!target) return;
    flushViewportCapture();
    pendingSourceRef.current = target.source;
    navigate(target.href, { replace: options.replace ?? false });
  }, [flushViewportCapture, navigate]);

  const replace = useCallback((targetHref: string, options: { source?: WorkbenchNavigationSource } = {}) => {
    open(targetHref, { replace: true, source: options.source ?? "user" });
  }, [open]);

  const goBack = useCallback(() => {
    flushViewportCapture();
    const result = goBackInWorkbenchStack(stackRef.current);
    if (!result.target) return;
    commitStack(result.stack);
    navigate(result.target.href, { replace: true });
  }, [commitStack, flushViewportCapture, navigate]);

  const goForward = useCallback(() => {
    flushViewportCapture();
    const result = goForwardInWorkbenchStack(stackRef.current);
    if (!result.target) return;
    commitStack(result.stack);
    navigate(result.target.href, { replace: true });
  }, [commitStack, flushViewportCapture, navigate]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isEditableEventTarget(event.target)) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        goBack();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goForward();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [goBack, goForward]);

  const value = useMemo<WorkbenchNavigationContextValue>(() => ({
    canGoBack: stack.back.length > 0,
    canGoForward: stack.forward.length > 0,
    current: stack.current,
    goBack,
    goForward,
    open,
    replace,
    stack,
    registerPageViewport,
    updateCurrentViewport,
  }), [goBack, goForward, open, registerPageViewport, replace, stack, updateCurrentViewport]);

  return (
    <WorkbenchNavigationContext.Provider value={value}>
      {children}
    </WorkbenchNavigationContext.Provider>
  );
}

export function useWorkbenchNavigation() {
  const context = useContext(WorkbenchNavigationContext);
  if (!context) {
    throw new Error("useWorkbenchNavigation must be used within WorkbenchNavigationProvider");
  }
  return context;
}

export function WorkbenchNavigationControls() {
  const navigation = useWorkbenchNavigation();
  return (
    <div className="orf-workbench-history-controls" aria-label="工作位置历史">
      <button
        type="button"
        className="orf-workbench-history-button orf-workbench-history-back"
        aria-label="回到上一个工作位置"
        title="回到上一个工作位置 (Alt+←)"
        disabled={!navigation.canGoBack}
        onClick={navigation.goBack}
      >
        <ChevronLeft className="h-4 w-4" />
      </button>
      <button
        type="button"
        className="orf-workbench-history-button orf-workbench-history-forward"
        aria-label="前进到下一个工作位置"
        title="前进到下一个工作位置 (Alt+→)"
        disabled={!navigation.canGoForward}
        onClick={navigation.goForward}
      >
        <ChevronRight className="h-4 w-4" />
      </button>
    </div>
  );
}

function initialWorkbenchStack(userId: string | null | undefined, href: string) {
  const stored = readWorkbenchNavigationStack(userId);
  const current = createWorkbenchLocation({ href, source: "route" });
  return current ? syncWorkbenchStackWithRouter(stored, current, "POP") : stored;
}

function readPageTop(target: PageViewport["target"]) {
  return Math.max(0, Math.round("scrollY" in target ? target.scrollY : target.scrollTop));
}

function sourceFromNavigationType(navigationType: string): WorkbenchNavigationSource {
  return navigationType === "POP" ? "route" : "user";
}

function isEditableEventTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest("input, textarea, select, [contenteditable]"));
}
