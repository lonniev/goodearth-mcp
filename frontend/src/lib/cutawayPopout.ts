// Popping the 3D cutaway out over the whole page, and back.
//
// A viewport-filling overlay rather than the Fullscreen API, which iPhone
// Safari offers only for video and which some iPad modes restrict.

/// Escape leaves the popped-out view; other keys are left to the canvas.
export function closesPopout(key: string): boolean {
  return key === "Escape" || key === "Esc";
}
