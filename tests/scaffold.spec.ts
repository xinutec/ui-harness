import { expect, test } from '@playwright/test';
import { expectBackClosesOverlay, expectBackGoesUp, expectUpInTheBar } from '../src/ui-harness';

/**
 * Fixture specs for the scaffold checks. They need history, which a
 * `setContent` page (about:blank) cannot push to, so each fixture is served at a
 * made-up origin by `page.route`.
 */
const ORIGIN = 'http://fixture.test';

async function serve(page: import('@playwright/test').Page, body: string): Promise<void> {
  await page.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${body}</body></html>`,
    }),
  );
}

/** A bar whose leading icon button shows `icon`, titled `title`. */
const bar = (icon: string, title = 'screen'): string =>
  `<ui-scaffold><mat-toolbar><button><mat-icon>${icon}</mat-icon></button><h1>${title}</h1></mat-toolbar></ui-scaffold>`;

/** A button opening a sheet, wired into history as `Sheets` wires it, or not at all. */
const opener = `
  <button id="wired">wired</button><button id="raw">raw</button>
  <script>
    const show = () => {
      const sheet = document.createElement('mat-bottom-sheet-container');
      sheet.textContent = 'a sheet';
      document.body.append(sheet);
      return sheet;
    };
    document.getElementById('wired').onclick = () => {
      const sheet = show();
      history.pushState({ overlay: true }, '');
      addEventListener('popstate', () => sheet.remove(), { once: true });
    };
    document.getElementById('raw').onclick = show;
  </script>`;

test('a detail screen leading with the arrow passes', async ({ page }) => {
  await serve(page, bar('arrow_back'));
  await page.goto(`${ORIGIN}/s/1`);
  await expectUpInTheBar(page);
});

// After a client-side navigation the URL changes before the bar redraws, so a
// check that read the icon once saw the old screen's `menu` (#1827).
test('a bar that redraws after the navigation is waited for', async ({ page }) => {
  await serve(
    page,
    `${bar('menu')}<script>setTimeout(() => { document.querySelector('mat-icon').textContent = 'arrow_back'; }, 300);</script>`,
  );
  await page.goto(`${ORIGIN}/s/1`);
  await expectUpInTheBar(page);
});

test('a detail screen that kept the root menu is named', async ({ page }) => {
  await serve(page, bar('menu'));
  await page.goto(`${ORIGIN}/s/1`);
  await expect(expectUpInTheBar(page)).rejects.toThrow(/leads with "menu", not arrow_back/);
});

test('a detail screen that never named itself is named', async ({ page }) => {
  await serve(page, bar('arrow_back', ''));
  await page.goto(`${ORIGIN}/s/1`);
  await expect(expectUpInTheBar(page)).rejects.toThrow(/heading is empty/);
});

test('back closes a sheet wired into history, and stays on the screen', async ({ page }) => {
  await serve(page, opener);
  await page.goto(`${ORIGIN}/`);
  await page.goto(`${ORIGIN}/s/1`);
  await expectBackClosesOverlay(page, () => page.locator('#wired').click());
});

test('back from an unwired sheet leaves the screen, and says so', async ({ page }) => {
  await serve(page, opener);
  await page.goto(`${ORIGIN}/`);
  await page.goto(`${ORIGIN}/s/1`);
  await expect(expectBackClosesOverlay(page, () => page.locator('#raw').click())).rejects.toThrow(
    /back left the screen/,
  );
});

/** A detail screen whose arrow goes to `/`, and which puts `/` beneath itself when it is first. */
const detail = (seeds: boolean, says = seeds): string => `
  <ui-scaffold><mat-toolbar><button id="up"><mat-icon>arrow_back</mat-icon></button><h1>a task</h1></mat-toolbar></ui-scaffold>
  <script>
    document.getElementById('up').onclick = () => { location.href = '/'; };
    if (${seeds} && history.state === null) {
      const here = location.pathname;
      history.replaceState({ upBeneath: true }, '', '/');
      history.pushState({}, '', here);
    }
    if (${says}) window.xinutecUpBeneath = () => history.state?.upBeneath !== true;
  </script>`;

test('back from a first screen that put up beneath it goes up', async ({ page }) => {
  await serve(page, detail(true));
  await expectBackGoesUp(page, `${ORIGIN}/t/92`);
});

test('back from a first screen with nothing beneath it leaves the app, and says so', async ({ page }) => {
  await serve(page, detail(false));
  await expect(expectBackGoesUp(page, `${ORIGIN}/t/92`)).rejects.toThrow(/leaves the app on a phone/);
});

test('a screen with no up has nothing to check', async ({ page }) => {
  await serve(page, bar('menu'));
  await expectBackGoesUp(page, `${ORIGIN}/`);
});

test('a top screen whose bar has no leading button has nothing to check', async ({ page }) => {
  await serve(page, '<ui-scaffold><mat-toolbar><h1>today</h1></mat-toolbar></ui-scaffold>');
  await expectBackGoesUp(page, `${ORIGIN}/today`);
});

// What a phone did: the entry was there, history.back() reached it, but WebView's
// own back skipped it and the app closed. Without the page saying so, the shell
// cannot know to go there.
test('up beneath that the page does not announce still leaves the app on a phone', async ({ page }) => {
  await serve(page, detail(true, false));
  await expect(expectBackGoesUp(page, `${ORIGIN}/t/92`)).rejects.toThrow(/does not say up is beneath it/);
});
