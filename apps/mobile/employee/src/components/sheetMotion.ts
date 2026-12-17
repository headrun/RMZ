/** Downward pulls follow the finger. Pulls above the resting point approach an 18pt limit. */
export function sheetDragY(pull: number, travel: number) {
  'worklet';
  return pull < 0 ? (18 * pull) / (72 - pull) : Math.min(pull, travel);
}

/** Project 150ms of release velocity, with a shorter threshold for compact panels. */
export function shouldDismissSheet(pull: number, velocityY: number, height: number, canceled: boolean) {
  'worklet';
  const threshold = Math.min(150, Math.max(52, height * 0.3));
  return !canceled && pull >= 12 && pull + velocityY * 0.15 >= threshold;
}
