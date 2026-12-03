import { Subject } from 'rxjs';
import { describe, expect, it } from 'vitest';

import { type Beneath, type History, isUpBeneath, overlayOnTop, putUpBeneath, UP_BENEATH, wireBack } from './history';

/** A history stack that records what was done to it. */
function stack(): History & { entries: unknown[] } {
  const entries: unknown[] = [null];
  return {
    entries,
    go: (_path, _query, state) => void entries.push(state),
    back: () => void entries.pop(),
    path: () => '/s/x?task=1',
    getState: () => entries.at(-1),
  };
}

describe('wireBack', () => {
  it('gives the overlay one history entry of its own', () => {
    const history = stack();
    wireBack(history, new Subject());
    expect(history.entries).toEqual([null, { overlay: true }]);
  });

  it('takes the entry away when the overlay closes some other way', () => {
    const history = stack();
    const closed = new Subject<void>();
    wireBack(history, closed);
    closed.next();
    expect(history.entries).toEqual([null]);
  });

  it('leaves the page alone when back is what closed it', () => {
    const history = stack();
    const closed = new Subject<void>();
    wireBack(history, closed);
    history.back();
    closed.next();
    expect(history.entries).toEqual([null]);
  });

  it('tells an overlay\'s entry from a screen\'s', () => {
    const history = stack();
    expect(overlayOnTop(history)).toBe(false);
    wireBack(history, new Subject());
    expect(overlayOnTop(history)).toBe(true);
  });
});

/** A history stack with a position, as the browser keeps one, recording each entry's path. */
function browser(path: string, state: unknown): Beneath & { entries: [string, unknown][] } {
  const entries: [string, unknown][] = [[path, state]];
  return {
    entries,
    path: () => entries[entries.length - 1][0],
    getState: () => entries[entries.length - 1][1],
    replaceState: (p, _query, s) => {
      entries[entries.length - 1] = [p, s];
    },
    go: (p, _query, s) => void entries.push([p, s]),
  };
}

describe('putUpBeneath', () => {
  it('puts up beneath the first screen, which keeps its own entry', () => {
    const history = browser('/t/92?x=1', { navigationId: 1 });
    putUpBeneath(history, '/');
    expect(history.entries).toEqual([
      ['/', { [UP_BENEATH]: true }],
      ['/t/92?x=1', { navigationId: 1 }],
    ]);
  });

  it('marks only the entry it made, so landing on it is told from landing anywhere', () => {
    const history = browser('/s/1', { [UP_BENEATH]: true });
    expect(isUpBeneath(history)).toBe(true);
    putUpBeneath(history, '/');
    expect(history.entries).toEqual([
      ['/', { [UP_BENEATH]: true }],
      ['/s/1', {}],
    ]);
    expect(isUpBeneath(history)).toBe(false);
  });
});
