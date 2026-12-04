/** Fit the draft to its content, keeping the toolbar reachable on short panels. */
export function bindComposerSize(input) {
  function resize() {
    if (!input.getClientRects().length) return; // Retry when its screen is visible.
    const previous = input.getBoundingClientRect().height;
    const transition = input.style.transition;
    input.style.transition = 'none';
    input.style.height = '0px';
    // A wrapped placeholder must not make an empty draft taller than its
    // minimum. Measure actual text only; CSS owns the empty-state height.
    const height = input.value === '' ? 0 : input.scrollHeight;
    // A tab that is in the background is throttled: a transition that
    // starts there never settles in time, so the height is written at
    // once and nothing is left to animate.
    if (input.ownerDocument?.hidden) {
      input.style.height = `${height}px`;
      void input.offsetHeight;
      input.style.transition = transition;
      return;
    }
    input.style.height = `${previous}px`;
    // Commit the old height before the CSS transition to the content height.
    void input.offsetHeight;
    input.style.transition = transition;
    input.style.height = `${height}px`;
  }
  input.addEventListener('input', resize);
  let width = -1;
  const observer = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === width) return;
    width = entry.contentRect.width;
    resize();
  });
  observer.observe(input);
  const fonts = input.ownerDocument?.fonts;
  fonts?.ready.then(resize);
  fonts?.addEventListener('loadingdone', resize);
  resize();
  return resize;
}
