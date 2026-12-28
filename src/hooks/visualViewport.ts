// On resize-to-fit browsers the layout viewport already excludes the keyboard.
export function keyboardInset(viewport = window.visualViewport) {
  return viewport?.scale === 1
    ? Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop))
    : 0;
}
