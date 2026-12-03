import type { Location } from '@angular/common';
import type { Observable } from 'rxjs';

/** The part of `Location` wiring an overlay into history uses. */
export type History = Pick<Location, 'go' | 'back' | 'path' | 'getState'>;

/**
 * Let the back gesture close an overlay, and close only the overlay.
 *
 * An overlay takes no part in history, so back goes to the page underneath and
 * Material's `closeOnNavigation` dismisses the overlay on the way past — on the
 * root screen, out of the app. So the overlay gets a history entry of its own
 * for back to spend itself on; nothing here closes anything. The entry has to be
 * taken away again when the overlay closes some other way, or the next back
 * press is spent on nothing.
 *
 * ⚠ An overlay that closes and navigates at once must not push the new screen
 * on top of its entry: the entry is only taken away after the exit animation,
 * when it is no longer on top, and is left under the new screen. So such a
 * navigation replaces the entry instead — see `Sheets.dismissTo`. Stepping past
 * a stranded entry on back was tried, and fights the router's own handling of
 * the same popstate (#1801).
 */
export function wireBack(history: History, closed: Observable<unknown>): void {
  // The same URL, so nothing routes: a step in history, not a place. `path(true)`
  // keeps the query and hash.
  history.go(history.path(true), '', { overlay: true });
  // Completes on its own after one emission, so there is nothing to unwind.
  closed.subscribe(() => {
    // Only if the step is still there: when back is what closed the overlay it has
    // already been popped, and a second `back()` would leave the page.
    if (overlayOnTop(history)) history.back();
  });
}

/** Whether the entry on top of history is an overlay's. */
export function overlayOnTop(history: Pick<History, 'getState'>): boolean {
  const state: unknown = history.getState();
  return typeof state === 'object' && state !== null && 'overlay' in state;
}

/**
 * The history-state key of the entry put beneath a first screen. Exported so
 * dev-lint can see the installed scaffold does this (`DL-ANGULAR-BACK-LEAVES-APP`).
 */
export const UP_BENEATH = 'upBeneath';

/**
 * The global the Android shell calls to ask whether up is beneath the screen on
 * view (`WebShellActivity.UP_BENEATH_PROBE`). WebView's own back skips an entry a
 * page added before the user touched it, so the shell reaches that one with
 * `history.back()`, and only when this says it is there.
 */
export const UP_BENEATH_PROBE = 'xinutecUpBeneath';

/** The part of `Location` putting up beneath a screen uses. */
export type Beneath = Pick<Location, 'replaceState' | 'go' | 'path' | 'getState'>;

/**
 * Put `up` beneath the screen on view, as an entry of its own.
 *
 * A link, a reload or the Android wrapper reopening the last page start the
 * app on a screen with nothing beneath it, so back left the app where the bar's
 * arrow goes up. The screen's entry becomes up's, and the screen is pushed
 * again on top with its own state, so the router still knows it. Android builds
 * the same synthetic stack for a deep link.
 */
export function putUpBeneath(history: Beneath, up: string): void {
  const here = history.path(true);
  const state: unknown = history.getState();
  let own = state;
  if (typeof state === 'object' && state !== null) {
    const copy: Record<string, unknown> = { ...state };
    delete copy[UP_BENEATH];
    own = copy;
  }
  history.replaceState(up, '', { [UP_BENEATH]: true });
  history.go(here, '', own);
}

/** Whether the entry on view is one `putUpBeneath` made: back has just landed on it. */
export function isUpBeneath(history: Pick<Beneath, 'getState'>): boolean {
  const state: unknown = history.getState();
  return typeof state === 'object' && state !== null && UP_BENEATH in state;
}
