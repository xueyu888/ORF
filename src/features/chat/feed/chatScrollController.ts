export const chatScrollProgrammaticAutoSettleFrames = 2;
export const chatScrollProgrammaticSmoothSettleMs = 360;
export const chatScrollUserIntentTrustMs = 1_200;
export const chatScrollUserScrollKeys = new Set(["ArrowDown", "ArrowUp", "End", "Home", "PageDown", "PageUp", " "]);
export const chatLayoutToggleAttribute = "data-chat-layout-toggle";
export const chatLayoutBlockAttribute = "data-chat-layout-block";

export type ChatScrollCommandKind =
  | "layout-correction"
  | "latest"
  | "message"
  | "reading-position"
  | "reaction-target"
  | "unread";

export type ChatScrollEventSource = "ambient" | "programmatic" | "user";

export type ChatScrollEventClassificationInput = {
  activelyViewed: boolean;
  now: number;
  programmatic: boolean;
  userIntentUntil: number;
};

export type ChatPendingScrollDisplacementInput = {
  clientHeight: number;
  expectedScrollTop?: number;
  firstUserInputScrollTop?: number;
  previousScrollTop: number;
  scrollHeight: number;
  scrollTop: number;
};

export function hasRecentChatScrollUserIntent(now: number, userIntentUntil: number) {
  return now <= userIntentUntil;
}

export function resolveClampedPendingScrollBaseline(
  baselineScrollTop: number | undefined,
  scrollHeight: number,
  clientHeight: number,
): number | undefined {
  if (baselineScrollTop === undefined) return undefined;
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  return Math.min(baselineScrollTop, maxScrollTop);
}

export function hasUserDisplacedPendingScroll(input: ChatPendingScrollDisplacementInput): boolean {
  if (input.scrollTop === input.previousScrollTop) return false;
  const maxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight);
  if (input.expectedScrollTop === undefined) {
    const clampedInputBaseline = resolveClampedPendingScrollBaseline(
      input.firstUserInputScrollTop,
      input.scrollHeight,
      input.clientHeight,
    );
    return clampedInputBaseline !== undefined && input.scrollTop !== clampedInputBaseline;
  }
  const clampedExpected = Math.min(input.expectedScrollTop, maxScrollTop);
  if (Math.abs(input.scrollTop - clampedExpected) > 2) return true;
  const atStrictBottom = maxScrollTop - input.scrollTop <= 1;
  return (
    atStrictBottom &&
    input.scrollTop - clampedExpected >= 1 &&
    input.scrollTop > input.previousScrollTop
  );
}

export function isChatLayoutToggleElement(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const toggle = target.closest<HTMLElement>(
    `[${chatLayoutToggleAttribute}="expand"], [${chatLayoutToggleAttribute}="collapse"]`,
  );
  if (!toggle || toggle.matches(":disabled") || toggle.getAttribute("aria-disabled") === "true") {
    return null;
  }
  return toggle;
}

export function isChatLayoutCollapseToggle(toggle: Element): boolean {
  return toggle.getAttribute(chatLayoutToggleAttribute) === "collapse";
}

export function shouldIgnoreChatScrollKeyForTarget(key: string, target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true']")) return true;
  if (
    key === " " &&
    target.closest(
      `button, [role='button'], [role='checkbox'], [role='radio'], [role='switch'], summary, [${chatLayoutToggleAttribute}='expand'], [${chatLayoutToggleAttribute}='collapse']`,
    )
  ) {
    return true;
  }
  return false;
}

export function classifyChatScrollEvent(input: ChatScrollEventClassificationInput): ChatScrollEventSource {
  if (input.programmatic) return "programmatic";
  if (!input.activelyViewed) return "ambient";
  return hasRecentChatScrollUserIntent(input.now, input.userIntentUntil) ? "user" : "ambient";
}

export function shouldRecordChatFeedReadingPosition(source: ChatScrollEventSource) {
  return source === "user";
}
