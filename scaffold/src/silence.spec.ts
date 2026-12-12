import { describe, expect, it } from 'vitest';

import { silence } from './silence';

describe('a failed request', () => {
  it('is silence when nothing came back, or a worker answered for the network', () => {
    expect([0, 504].map(silence)).toEqual([true, true]);
  });

  it('is an answer when the server said anything else', () => {
    expect([400, 401, 404, 500, 502, 503].map(silence)).toEqual([false, false, false, false, false, false]);
  });
});
