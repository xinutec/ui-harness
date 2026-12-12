import { Injectable } from '@angular/core';

import { LinkClock } from './link-clock';

export { ATTEMPT_MS, RETRY_MS, wait } from './link-clock';

/**
 * The app's one [[LinkClock]]. Apart from it so the clock is a plain class the
 * scaffold's jsdom tests can load: they do not compile decorators.
 */
@Injectable({ providedIn: 'root' })
export class Link extends LinkClock {}
