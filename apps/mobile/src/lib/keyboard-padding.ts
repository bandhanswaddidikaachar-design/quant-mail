/**
 * Pure keyboard padding rules for the native composer and the Quanty sheet. No react-native
 * imports so vitest can load it.
 *
 * Exactly one layer lifts content above the keyboard on each platform:
 * - Android: the window resizes (app.json softwareKeyboardLayoutMode "resize"), so nothing may add
 *   a lift and the gesture-bar inset is already below the visible window while the keyboard is up.
 * - iOS: the window does not resize, so the screen lifts itself by the measured overlap.
 * Adding a lift or a gesture inset on top of the Android resize is the double lift.
 */

function clean(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Extra bottom padding that raises content above the keyboard. Always 0 on Android. */
export function keyboardLift(platform: string, measuredOverlap: number | null | undefined): number {
  return platform === 'ios' ? Math.round(clean(measuredOverlap)) : 0;
}

/**
 * Gesture-bar inset a route wrapper reserves around a screen that handles the keyboard itself.
 * It never exceeds what the keyboard does not already cover, and is 0 on Android while the keyboard
 * is open because the resized window already ends above the gesture bar.
 */
export function routeBottomInset(
  platform: string,
  safeBottom: number | null | undefined,
  keyboardHeight: number | null | undefined,
): number {
  const safe = clean(safeBottom);
  const height = clean(keyboardHeight);
  if (height === 0) return safe;
  return platform === 'ios' ? Math.max(0, safe - height) : 0;
}
