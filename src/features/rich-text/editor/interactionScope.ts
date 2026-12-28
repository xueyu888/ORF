// Observe positive destinations. Native pickers and window deactivation can
// both produce a blur with no destination, even though editing continues.
export function interactionScope(
  root: HTMLElement,
  portal: HTMLElement,
  onActive: (active: boolean) => void,
  onLeave: () => void,
) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let active = false;
  let composing = false;
  let outside = false;
  let modal = false;
  const leave = () => {
    if (!active || modal || composing || !outside) return;
    active = false;
    onActive(false);
    onLeave();
  };
  const visit = (event: Event) => {
    if (modal) return;
    const path = event.composedPath();
    outside = !path.includes(root) && !path.includes(portal);
    if (outside) leave();
    else if (event.type === "focusin") {
      active = true;
      onActive(true);
    }
  };
  document.addEventListener("focusin", visit, options);
  document.addEventListener("pointerdown", visit, options);
  const finishComposition = () => {
    composing = false;
    // Let ProseMirror consume the committed DOM mutation before leaving.
    queueMicrotask(() => { if (!controller.signal.aborted) leave(); });
  };
  for (const owner of [root, portal]) {
    owner.addEventListener("compositionstart", () => { composing = true; }, options);
    owner.addEventListener("compositionend", finishComposition, { signal: controller.signal });
  }
  return {
    setModal(open: boolean) { modal = open; },
    destroy() { controller.abort(); },
  };
}
