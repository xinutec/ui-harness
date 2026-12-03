import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
// ⚠ TYPE-ONLY, so this module pulls in NO copy of @playwright/test at runtime. A
// consuming app resolves it from its OWN node_modules, and a second copy makes
// Playwright see two instances and every suite die with "No tests found". Hence the
// assertions here throw plain Errors; the app's own specs keep using real `expect`.
import type { Locator, Page, TestInfo } from "@playwright/test";

/** The default noise floors of the layout checks, in px. */
const OVERLAP_TOL = 1.5;
const TEXT_MIN_PX = 3;
const ICON_MIN_PX = 1;
const OVERFLOW_TOL = 1;

/** A layout assertion failed. Thrown, not `expect`ed — see the import note above. */
class LayoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LayoutError";
	}
}

/**
 * ui-harness — the fleet's shared phone-width layout checks (L2 of
 * dev-lint/docs/layout-quality-architecture.md). Render a page in a real browser at
 * true device geometry and assert about the *painted pixels*, not the source. Born in
 * the life app from bugs that all read fine in code and were only visible on the
 * phone: a 497px toggle row in a 380px sheet, nested scrollers that broke swipe, text
 * colliding at 412px.
 *
 * Consumed by RELATIVE import from each app's e2e/ — Playwright transpiles TS outside
 * node_modules, and a `file:` dep symlink would not be transpiled. Five apps ride on
 * these functions, so a change here means running this package's own fixture specs.
 *
 * ⚠ Every `find*` below is serialised by `page.evaluate` and re-parsed inside the
 * browser, so it closes over NOTHING from this module — only its `args`. That is why
 * the small `selectorOf(el)` helper is written out again in each rather than hoisted: a
 * shared one is out of scope in the page and throws `ReferenceError` at the first
 * offender it tries to name.
 *
 * The core signal is text-on-text collision: in a correct layout no two pieces of text
 * share pixels. Measured at the glyph level, since `Range.getClientRects()` returns one
 * box per *visual line* — so wrapping is handled, and a paragraph wrapping around an
 * inline `<b>` does not produce one union box that spuriously overlaps its own child.
 */

/** A single rendered line of text and where it sits in the viewport. */
export interface TextRect {
	text: string;
	x: number;
	y: number;
	w: number;
	h: number;
	/** Which text node this came from — same-node rects never "collide". */
	node?: number;
}

export interface OverlapPair {
	a: TextRect;
	b: TextRect;
	/** Intersection box — how much they actually share. */
	overlap: { w: number; h: number };
}

/**
 * A text rect plus what findTextOverlaps needs to tell a collision from a
 * paint-over, kept off the exported shape because it is scaffolding, not a
 * measurement anyone should read.
 */
interface ScoredRect extends TextRect {
	/** The nearest fixed/sticky ancestor's box, if this text is out of flow. */
	bar: { top: number; bottom: number; height: number } | null;
	/** Pixels this text could still be moved up (i.e. scrolled down) by. */
	canUp: number;
	/** Pixels it could still be moved down by. */
	canDown: number;
	/** Its scrollport's height — a bar taller than this is never scrolled clear. */
	portH: number;
}

/**
 * Runs in the browser. Collects every visible text node's per-line glyph
 * rectangles, then returns all pairs that intersect by more than `tol`
 * pixels in BOTH axes (so merely-touching edges and sub-pixel antialiasing
 * seams don't count). Pure DOM — serialised into `page.evaluate`.
 */
export function findTextOverlaps(args: [string | null, number]): OverlapPair[] {
	const [rootSel, tol] = args;
	// Scope to a container when given — measuring a modal (a bottom sheet)
	// means measuring only ITS text. An open sheet is opaque and covers the
	// list behind it, but getClientRects can't see occlusion, so a whole-body
	// scan would count the covered list text as colliding with the sheet text
	// drawn on top. That's a false positive; the container scope removes it.
	const root = rootSel ? document.querySelector(rootSel) : document.body;
	if (!root) return [];

	/** The nearest fixed/sticky ancestor's box — non-null means "out of flow". */
	const barOver = (el: Element): { top: number; bottom: number; height: number } | null => {
		for (let p: Element | null = el; p; p = p.parentElement) {
			const pos = getComputedStyle(p).position;
			if (pos === "fixed" || pos === "sticky") {
				const b = p.getBoundingClientRect();
				return { top: b.top, bottom: b.bottom, height: b.height };
			}
		}
		return null;
	};
	/** How far this text can still travel, and in what it travels. */
	const headroom = (el: Element): { canUp: number; canDown: number; portH: number } => {
		for (let p: Element | null = el; p; p = p.parentElement) {
			const st = getComputedStyle(p);
			const e = p as HTMLElement;
			if (
				(st.overflowY === "auto" || st.overflowY === "scroll") &&
				e.scrollHeight > e.clientHeight + 1
			) {
				return {
					canUp: e.scrollHeight - e.clientHeight - e.scrollTop,
					canDown: e.scrollTop,
					portH: e.clientHeight,
				};
			}
		}
		const de = (document.scrollingElement ?? document.documentElement) as HTMLElement;
		return {
			canUp: de.scrollHeight - de.clientHeight - de.scrollTop,
			canDown: de.scrollTop,
			portH: de.clientHeight,
		};
	};

	const rects: ScoredRect[] = [];
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let nodeIdx = 0;
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const text = (node.textContent ?? "").trim();
		if (!text) continue;
		const parent = node.parentElement;
		if (!parent) continue;
		// An icon-font ligature (`<mat-icon>warning</mat-icon>`) keeps its source
		// word in the DOM but paints a single glyph — it isn't readable text, and
		// things legitimately sit on top of an icon (a matBadge count on the
		// corner). Measuring the ligature word "warning" against the badge "3" is
		// a false collision. Skip icon text; a badge over real prose still flags.
		if (parent.closest("mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded")) {
			continue;
		}
		if (!parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
		nodeIdx++;
		const range = document.createRange();
		range.selectNodeContents(node);
		for (const r of Array.from(range.getClientRects())) {
			// Clip the glyph box to every overflow-clipping ancestor: an
			// ellipsized nowrap line reports its FULL laid-out width here, but
			// everything past the ancestor's `overflow: hidden` edge is never
			// painted, so it can't visually collide with anything. Without this,
			// every ellipsized list title "overlaps" the pill sitting after it.
			let x1 = r.x;
			let y1 = r.y;
			let x2 = r.right;
			let y2 = r.bottom;
			for (let p: Element | null = parent; p; p = p.parentElement) {
				const ps = getComputedStyle(p);
				if (ps.overflowX !== "visible" || ps.overflowY !== "visible") {
					const pb = p.getBoundingClientRect();
					x1 = Math.max(x1, pb.x);
					y1 = Math.max(y1, pb.y);
					x2 = Math.min(x2, pb.right);
					y2 = Math.min(y2, pb.bottom);
				}
			}
			if (x2 - x1 < 1 || y2 - y1 < 1) continue;
			rects.push({
				text,
				x: x1,
				y: y1,
				w: x2 - x1,
				h: y2 - y1,
				node: nodeIdx,
				bar: barOver(parent),
				...headroom(parent),
			});
		}
	}

	// Scrolling content passes BEHIND a fixed bar — that is what scrolling is, not a
	// collision. So when exactly one side of a pair is out of flow, ask whether the
	// other could still be scrolled out from under it. If it could, the text is one
	// swipe from readable and this snapshot caught it mid-journey. If it could not,
	// it is permanently buried (a page missing its nav-clearance) and that IS the
	// defect — the same scroll test findClippedText uses to tell a transient clip
	// from a permanent shear. Without this, every scrolling page with a bar trips.
	const scrollsClear = (flow: ScoredRect, bar: { top: number; bottom: number; height: number }): boolean => {
		// A full-height side rail is never escaped by scrolling vertically, however
		// long the page: "the page can move" is not "the text can get out".
		if (bar.height > flow.portH * 0.9) return false;
		// Either direction will do — which one depends on whether the bar is above or
		// below, and at the bar's own edge the two are the same question.
		return flow.canUp >= flow.y + flow.h - bar.top || flow.canDown >= bar.bottom - flow.y;
	};
	const plain = (r: ScoredRect): TextRect => ({ text: r.text, x: r.x, y: r.y, w: r.w, h: r.h, node: r.node });

	const pairs: OverlapPair[] = [];
	for (const [i, a] of rects.entries()) {
		for (let j = i + 1; j < rects.length; j++) {
			const b = rects[j];
			// j is bounded by rects.length, so this cannot miss; the check is what
			// lets the type say so, instead of an assertion claiming it.
			if (b === undefined) continue;
			// One text node can't collide with itself — Chrome reports an extra
			// same-position fragment rect for ellipsized text.
			if (a.node === b.node) continue;
			const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
			const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
			if (ox <= tol || oy <= tol) continue;
			// Two bars painted on the same pixels are a real fault; only a
			// bar-over-content pair gets the scroll test.
			if (a.bar && !b.bar && scrollsClear(b, a.bar)) continue;
			if (b.bar && !a.bar && scrollsClear(a, b.bar)) continue;
			pairs.push({ a: plain(a), b: plain(b), overlap: { w: ox, h: oy } });
		}
	}
	return pairs;
}

/**
 * Wait out every finite animation, so a check measures the layout rather than a
 * frame of a transition: tasks' overflow menu, measured while Material still
 * scaled it up, read its icon as clipped. Infinite ones (a spinner) never finish.
 */
async function settle(page: Page): Promise<void> {
	await page.evaluate(() =>
		Promise.all(
			document
				.getAnimations()
				.filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
				// dev-lint: allow-ignored-error a cancelled animation is gone: nothing left to wait for
				.map((a) => a.finished.catch(() => undefined)),
		),
	);
}

/**
 * Settle the page, then write a full-page screenshot to a stable, predictable
 * path (pass OR fail) — eyeballing the render is the habit this whole tool exists
 * to make cheap. Playwright's own report dir is wiped on a passing test, so we
 * keep our own copy under ui-snapshots/ (git-ignored). Returns nothing; also
 * attaches it to the test report.
 */
async function settleAndSnapshot(page: Page, testInfo: TestInfo): Promise<void> {
	await settle(page);
	const slug = testInfo.title.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
	const path = join(testInfo.project.testDir, "..", "ui-snapshots", `${slug}.png`);
	await mkdir(dirname(path), { recursive: true });
	const shot = await page.screenshot({ fullPage: true, path });
	await testInfo.attach("rendered", { body: shot, contentType: "image/png" });
}

/**
 * Assert no two pieces of rendered text overlap. On failure, lists the
 * colliding text and by how much, so the report says *what* collided
 * rather than just "pixels differ". Always leaves a full-page screenshot
 * artifact for the eye-check this whole tool exists to make routine.
 */
export async function expectNoTextOverlaps(
	page: Page,
	testInfo: TestInfo,
	rootSel: string | null = null,
	tol = OVERLAP_TOL,
): Promise<void> {
	await settleAndSnapshot(page, testInfo);
	fail(await overlapProblem(page, rootSel, tol));
}

async function overlapProblem(page: Page, rootSel: string | null, tol: number): Promise<string | null> {
	const overlaps = await page.evaluate(findTextOverlaps, [rootSel, tol] as [string | null, number]);
	if (overlaps.length === 0) return null;
	const detail = overlaps
		.map((p) => `  "${p.a.text}" ∩ "${p.b.text}" — ${p.overlap.w.toFixed(1)}×${p.overlap.h.toFixed(1)}px`)
		.join("\n");
	return `Text overlaps detected (${overlaps.length}):\n${detail}`;
}

/** A line of text whose top or bottom edge is sheared off by an ancestor. */
export interface ClippedText {
	text: string;
	/** Which edge is cut — a floating field label sheared at the top is `top`. */
	edge: "top" | "bottom";
	clippedPx: number;
	/** The clipping ancestor (tag + leading classes). */
	by: string;
}

/**
 * Runs in the browser. The failure class neither overlap nor overflow can see: visible
 * text whose TOP or BOTTOM is sheared off by an overflow-clipping ancestor and **cannot
 * be scrolled back into view** — the "label cut in half" bug (life's Find-on-Waitrose
 * "Search" label, halved by `mat-dialog-content`'s zeroed top padding). The inverse of
 * findTextOverlaps' clip-to-ancestor logic: there, paint-clipped text is discarded so
 * it cannot collide; here that same clipping IS the defect.
 *
 * ⚠ The scroll test is what keeps it honest. Text off the top of a scroller you have
 * scrolled past is transient — only a clip in a direction the container CANNOT scroll
 * is a permanent shear, and an `overflow:hidden` box never scrolls. Normal padded
 * content never trips it: the first line box sits at the padding edge, INSIDE the
 * ancestor, so there is nothing above to cut.
 *
 * `args` is [rootSel, minPx]: scope to a container, and ignore shears under `minPx`
 * (sub-pixel line-leading, antialiasing). Horizontal clips belong to
 * findHorizontalOverflow.
 */
export function findClippedText(args: [string | null, number]): ClippedText[] {
	const [rootSel, minPx] = args;
	const root = rootSel ? document.querySelector(rootSel) : document.body;
	if (!root) return [];
	const selectorOf = (el: Element): string => {
		const cls =
			typeof el.className === "string" && el.className.trim()
				? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
				: "";
		return el.tagName.toLowerCase() + cls;
	};
	const out: ClippedText[] = [];
	const seen = new Set<string>();
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let nodeIdx = 0;
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const text = (node.textContent ?? "").trim();
		if (!text) continue;
		const parent = node.parentElement;
		if (!parent) continue;
		// Icon-font ligatures paint a single glyph, not readable text (same skip as
		// the overlap check) — an icon straddling a clip edge isn't a sheared word.
		if (parent.closest("mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded")) continue;
		// Not painted, so not sheared: hidden, transparent, or in a closed <details>
		// (health's Performance panel, whose headings Chrome still lays out).
		if (!parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
		nodeIdx++;
		const range = document.createRange();
		range.selectNodeContents(node);
		for (const r of Array.from(range.getClientRects())) {
			if (r.height < 1) continue;
			// The part of the line still painted: each clipping ancestor sees only what
			// the ones inside it left (coach's shell sheared a line its own content
			// scroller had already clipped, and could scroll back).
			let top = r.top;
			let bottom = r.bottom;
			// Walk clipping ancestors — element only, stopping before body/html: the
			// viewport "clips" everything below the fold, but that's page scroll, not
			// a shear.
			for (
				let p: Element | null = parent;
				p && p !== document.body && p !== document.documentElement;
				p = p.parentElement
			) {
				const ps = getComputedStyle(p);
				if (ps.overflowY === "visible") continue; // this ancestor doesn't clip vertically
				const pb = p.getBoundingClientRect();
				const el = p as HTMLElement;
				// Only `auto`/`scroll` can actually be scrolled back to reveal the clip.
				// `overflow: hidden`/`clip` report scrollHeight > clientHeight but the
				// user can't move them — a partial clip there is permanent.
				const scrollableY = ps.overflowY === "auto" || ps.overflowY === "scroll";
				const canScrollUp = scrollableY && el.scrollTop > 1;
				const canScrollDown = scrollableY && el.scrollTop < el.scrollHeight - el.clientHeight - 1;
				// How much of the line still shows inside this ancestor; a line fully
				// outside is hidden/off-screen, a different concern than a half-cut one.
				const visible = Math.min(bottom, pb.bottom) - Math.max(top, pb.top);
				if (visible < minPx) break;
				const topClip = pb.top - top; // >0 → line rises above the ancestor's top
				const botClip = bottom - pb.bottom; // >0 → line drops below the bottom
				const flag = (edge: "top" | "bottom", clip: number): void => {
					const key = `${nodeIdx}:${edge}`;
					if (seen.has(key)) return;
					seen.add(key);
					out.push({ text, edge, clippedPx: Math.round(clip * 10) / 10, by: selectorOf(p as Element) });
				};
				if (topClip > minPx && !canScrollUp) flag("top", topClip);
				if (botClip > minPx && !canScrollDown) flag("bottom", botClip);
				top = Math.max(top, pb.top);
				bottom = Math.min(bottom, pb.bottom);
			}
		}
	}
	return out;
}

/** An icon whose own box is painted too small to show its glyph. */
export interface ClippedIcon {
	/** The ligature name — `hourglass_top` — which is also the element's text. */
	icon: string;
	/** Painted content box, px. */
	painted: number;
	/** The glyph's design size (font-size), px. */
	glyph: number;
	axis: "width" | "height";
	/** The icon's parent (tag + leading classes) — the flex row that squeezed it. */
	inside: string;
}

/**
 * Runs in the browser. The failure class the text checks deliberately skip: an icon
 * squeezed BELOW its glyph and clipped by its own box.
 *
 * `mat-icon` ships with `overflow: hidden`, and a flex item whose overflow is not
 * `visible` loses the `min-width: auto` floor that stops it collapsing below its
 * content. Put one beside a text sibling — whose `flex-basis: auto` resolves to the
 * whole unwrapped sentence — and the icon absorbs nearly all the row's shrink, then is
 * clipped rather than scaled, painting as a fragment of a glyph (recall's "Still being
 * finalized" banner: 9.6px of a 24px hourglass, while the sentence beside it lost
 * 0.7px and looked fine).
 *
 * Nothing else here can see it: shrinking is precisely what avoids overflow, so there
 * is no horizontal overflow, no text overlap and no occlusion, and findClippedText
 * skips icon ligatures on purpose.
 *
 * ⚠ The discriminator is the painted box against the FONT-SIZE, not scrollWidth: with
 * the icon font unloaded the content is the literal ligature word and scrollWidth is
 * huge, which would flag every icon in the app. Font-size is stable either way — pair
 * this with expectIconFontLoaded, which owns that failure.
 *
 * `args` is [rootSel, minPx]: scope to a container, and ignore squeezes under `minPx`
 * (sub-pixel rounding; a 0.7px loss is invisible and not worth a failure).
 */
export function findClippedIcons(args: [string | null, number]): ClippedIcon[] {
	const [rootSel, minPx] = args;
	const root = rootSel ? document.querySelector(rootSel) : document.body;
	if (!root) return [];
	const selectorOf = (el: Element | null): string => {
		if (!el) return "(detached)";
		const cls =
			typeof el.className === "string" && el.className.trim()
				? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
				: "";
		return el.tagName.toLowerCase() + cls;
	};
	const out: ClippedIcon[] = [];
	const sel = "mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded";
	for (const el of Array.from(root.querySelectorAll(sel))) {
		const st = getComputedStyle(el);
		if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
		// Only a box that CLIPS can hide part of its glyph; `overflow: visible` spills
		// the icon outside its box, which is ugly but not this defect.
		if (st.overflowX === "visible" && st.overflowY === "visible") continue;
		const box = el.getBoundingClientRect();
		if (box.width === 0 || box.height === 0) continue; // laid out but not painted
		const glyph = Number.parseFloat(st.fontSize);
		if (!Number.isFinite(glyph) || glyph <= 0) continue;
		const icon = (el.textContent ?? "").trim();
		const flag = (axis: "width" | "height", painted: number): void => {
			if (painted + minPx >= glyph) return;
			out.push({
				icon,
				painted: Math.round(painted * 10) / 10,
				glyph: Math.round(glyph * 10) / 10,
				axis,
				inside: selectorOf(el.parentElement),
			});
		};
		if (st.overflowX !== "visible") flag("width", box.width);
		if (st.overflowY !== "visible") flag("height", box.height);
	}
	return out;
}

/**
 * Assert every icon has room for its glyph. `rootSel` scopes to a container;
 * `minPx` is the squeeze ignored as sub-pixel noise. Call `expectIconFontLoaded`
 * alongside it — this one measures boxes, that one proves the glyphs exist.
 */
export async function expectNoClippedIcons(
	page: Page,
	testInfo: TestInfo,
	rootSel: string | null = null,
	minPx = ICON_MIN_PX,
): Promise<void> {
	await settleAndSnapshot(page, testInfo);
	fail(await clippedIconProblem(page, rootSel, minPx));
}

async function clippedIconProblem(page: Page, rootSel: string | null, minPx: number): Promise<string | null> {
	const clips = await page.evaluate(findClippedIcons, [rootSel, minPx] as [string | null, number]);
	if (clips.length === 0) return null;
	const detail = clips
		.map((c) => `  ${c.icon || "(icon)"}: ${c.painted}px of a ${c.glyph}px glyph (${c.axis}), inside ${c.inside}`)
		.join("\n");
	return `Icons squeezed below their glyph and clipped (${clips.length}):\n${detail}`;
}

/**
 * Assert no visible text is permanently sheared by a clipping ancestor. `rootSel`
 * scopes to a container (an open dialog); `minPx` is the shear ignored as
 * sub-pixel noise. Leaves the same screenshot artifact as the other checks.
 */
export async function expectNoClippedText(
	page: Page,
	testInfo: TestInfo,
	rootSel: string | null = null,
	minPx = TEXT_MIN_PX,
): Promise<void> {
	await settleAndSnapshot(page, testInfo);
	fail(await clippedTextProblem(page, rootSel, minPx));
}

async function clippedTextProblem(page: Page, rootSel: string | null, minPx: number): Promise<string | null> {
	const clips = await page.evaluate(findClippedText, [rootSel, minPx] as [string | null, number]);
	if (clips.length === 0) return null;
	const detail = clips
		.map((c) => `  "${c.text}" — ${c.clippedPx}px off the ${c.edge}, sheared by ${c.by} (can't scroll to it)`)
		.join("\n");
	return `Text clipped by an overflow edge (${clips.length}):\n${detail}`;
}

/** An element whose right edge spills past the viewport (or the given root). */
export interface Overflower {
	sel: string;
	text: string;
	/** How far past that edge it reaches, in px (always positive). */
	spill: number;
	/** Which edge it escapes. The two fail differently: `right` usually shows up as
	 *  a sideways page scroll, while `left` is SILENT — there is no scroll room left
	 *  of the origin in LTR, so the content is simply unreachable. */
	side: "left" | "right";
}

/**
 * Runs in the browser. The other phone-width failure class: content wider than the
 * screen, which either forces a horizontal page scroll or spills out of a fixed
 * container like a bottom sheet. `mat-button-toggle-group` is the classic culprit — one
 * non-wrapping row, so five typed options with icons exceed 412px.
 *
 * Flags every visible element whose right edge sits more than `tol` past `root`'s,
 * except inside a container named in `allow`.
 *
 * ⚠ `allow` is an explicit list because the "obvious" computed-style test (overflow-x:
 * auto/scroll) is a trap: per CSS, `overflow-y: auto` forces overflow-x to compute to
 * auto as well, so every merely-vertically-scrollable container silently exempted
 * everything inside it — which is how a 497px toggle row hid inside a 380px sheet.
 *
 * `args` is [rootSel|null, tol, allow]; a null root means the viewport.
 */
export function findHorizontalOverflow(args: [string | null, number, string[]]): {
	rootWidth: number;
	scrollOverflow: number;
	offenders: Overflower[];
} {
	const [rootSel, tol, allow] = args;
	const root = rootSel ? document.querySelector(rootSel) : document.documentElement;
	if (!root) return { rootWidth: 0, scrollOverflow: 0, offenders: [] };
	const rootRect = root.getBoundingClientRect();
	// documentElement.clientWidth, NOT window.innerWidth: under mobile
	// emulation an overflowing page EXPANDS innerWidth to the layout width
	// (700px div → innerWidth 700), so an innerWidth-keyed check goes blind
	// exactly when there's something to catch. clientWidth stays the true
	// viewport. (Found by this package's own fixture specs.)
	const rightEdge = rootSel ? rootRect.right : document.documentElement.clientWidth;
	// The other edge. A right-hand spill announces itself (the page scrolls
	// sideways); escaping LEFT does not — LTR gives no scroll room left of the
	// origin, so the content is just gone, unreadable and unreachable, while every
	// right-edge check stays green. That is exactly how life's wellbeing chart
	// shipped with axis words off the screen and three passing tests.
	const leftEdge = rootSel ? rootRect.left : 0;

	const inAllowedScroller = (el: Element): boolean =>
		allow.some((sel) => el.closest(sel) !== null);
	const selectorOf = (el: Element): string => {
		const cls = typeof el.className === "string" && el.className.trim()
			? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
			: "";
		return el.tagName.toLowerCase() + cls;
	};

	const seen = new Set<string>();
	const offenders: Overflower[] = [];
	for (const el of Array.from(root.querySelectorAll("*"))) {
		const style = getComputedStyle(el);
		if (style.visibility === "hidden" || style.display === "none") continue;
		// fixed/sticky elements AND their descendants are out of normal flow: they never
		// add to scrollWidth, so they cannot cause the page scroll this targets. And a
		// viewport-width fixed bar spans the full innerWidth, so once a vertical
		// scrollbar shrinks clientWidth the bar — and everything laid out inside it —
		// appears to spill by exactly the scrollbar width, a phantom every scrolling
		// page would trip. Genuinely off-screen fixed content is the occlusion check's.
		let inFixed = false;
		for (let p: Element | null = el; p; p = p.parentElement) {
			const pos = getComputedStyle(p).position;
			if (pos === "fixed" || pos === "sticky") {
				inFixed = true;
				break;
			}
		}
		if (inFixed) continue;
		if (inAllowedScroller(el)) continue;
		const r = el.getBoundingClientRect();
		if (r.width < 1 || r.height < 1) continue;
		// Both edges. An element can only escape one of them at a phone width
		// without being wider than the screen — and if it IS wider, the right-hand
		// spill is the one that names the cause, so it wins the tie.
		const overRight = r.right - rightEdge;
		const overLeft = leftEdge - r.left;
		const [spill, side]: [number, "left" | "right"] =
			overRight > tol ? [overRight, "right"] : [overLeft, "left"];
		if (spill <= tol) continue;
		const sel = selectorOf(el);
		// One row per (selector, side, rounded-spill) so a stack of nested offenders
		// that all spill by the same amount collapses to its outermost note.
		const key = `${sel}@${side}@${Math.round(spill)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		offenders.push({ sel, text: (el.textContent ?? "").trim().slice(0, 40), spill, side });
	}
	offenders.sort((a, b) => b.spill - a.spill);

	// scrollWidth vs clientWidth on the root is the single scalar "does it spill"
	// signal, independent of the per-element attribution above.
	const scrollOverflow = rootSel
		? (root as HTMLElement).scrollWidth - (root as HTMLElement).clientWidth
		: document.documentElement.scrollWidth - document.documentElement.clientWidth;
	return { rootWidth: rightEdge - rootRect.left, scrollOverflow, offenders };
}

/**
 * Assert nothing spills past the right edge at a phone width. `rootSel` scopes
 * the check to a container (e.g. an open bottom sheet); omit it to check the
 * whole viewport. `allow` names containers that scroll horizontally on purpose
 * (see findHorizontalOverflow for why this is an explicit list). Leaves the
 * same screenshot artifact as the overlap check.
 */
export async function expectNoHorizontalOverflow(
	page: Page,
	testInfo: TestInfo,
	rootSel: string | null = null,
	allow: string[] = [],
	tol = OVERFLOW_TOL,
): Promise<void> {
	await settleAndSnapshot(page, testInfo);
	fail(await overflowProblem(page, rootSel, allow, tol));
}

async function overflowProblem(
	page: Page,
	rootSel: string | null,
	allow: string[],
	tol: number,
): Promise<string | null> {
	const { offenders } = await page.evaluate(findHorizontalOverflow, [rootSel, tol, allow] as [
		string | null,
		number,
		string[],
	]);
	if (offenders.length === 0) return null;
	const detail = offenders
		.map(
			(o) =>
				`  ${o.sel} — ${o.side === "left" ? "clipped OFF the left edge by" : "spills past the right edge by"} ` +
				`${o.spill.toFixed(1)}px${o.text ? ` — "${o.text}"` : ""}`,
		)
		.join("\n");
	const clipped = offenders.filter((o) => o.side === "left").length;
	// Name the silent failure explicitly: a right-hand spill is visible (the page
	// scrolls), while content off the left edge is simply unreadable and leaves no
	// trace for any other check to find.
	const hint = clipped
		? `\n${clipped} of these are off the LEFT edge — unreachable, and they cause no page scroll to give them away.`
		: "";
	return `Content outside the viewport at phone width (${offenders.length}):\n${detail}${hint}`;
}

/** Throws what a check found, if it found anything. */
function fail(problem: string | null): void {
	if (problem !== null) throw new LayoutError(problem);
}

/** Where {@link expectCleanLayout} looks, and what may scroll sideways there. */
export interface CleanLayoutOptions {
	/** A container to scope to (an open sheet or dialog); the whole page if absent. */
	root?: string | null;
	/** Intended horizontal scrollers, as `expectNoHorizontalOverflow`'s `allow`. */
	allow?: string[];
}

/**
 * The layout checks as one set: overlapping text, clipped text, clipped icons,
 * horizontal overflow. Each catches what the others cannot, and an app that ran
 * only some of them shipped what the rest would have caught (messages' unread count,
 * cut in half by its list row, passed the overlap and overflow checks). Reports
 * every failing check at once. dev-lint's DL-E2E-LAYOUT-SET requires it wherever a
 * spec calls one of the four alone.
 */
export async function expectCleanLayout(
	page: Page,
	testInfo: TestInfo,
	{ root = null, allow = [] }: CleanLayoutOptions = {},
): Promise<void> {
	await settleAndSnapshot(page, testInfo);
	const problems = [
		await overlapProblem(page, root, OVERLAP_TOL),
		await clippedTextProblem(page, root, TEXT_MIN_PX),
		await clippedIconProblem(page, root, ICON_MIN_PX),
		await overflowProblem(page, root, allow, OVERFLOW_TOL),
	].filter((p) => p !== null);
	if (problems.length > 0) throw new LayoutError(problems.join("\n\n"));
}

/** An interactive control hidden behind another painted element at its centre. */
export interface Occlusion {
	sel: string;
	text: string;
	/** What sits on top at the control's centre point. */
	by: string;
}

/**
 * Runs in the browser. The third failure class, invisible to both checks above: an
 * interactive control drawn UNDER a fixed bar. Text-overlap cannot catch it (the label
 * collides with nothing — it is painted behind), overflow cannot (the element fits the
 * viewport, it is just hidden). Found live in coach, where the log-a-set FAB sank
 * behind the bottom nav once a media query dropped its nav-clearance.
 *
 * Hit-tests each visible control's own centre with `document.elementFromPoint`: a
 * reachable control returns itself or a descendant, anything else on top means it
 * cannot be tapped. Controls whose centre is off-screen, or outside a scrolling
 * ancestor, are skipped — a scroll concern, not occlusion. `elementFromPoint` honours `pointer-events`, so a
 * `pointer-events:none` overlay wrapper is transparent and does not false-positive.
 *
 * `args` is [selector, allow]; `allow` names containers whose controls are
 * intentionally covered, such as an open modal's backdrop.
 */
export function findOccludedControls(args: [string, string[]]): Occlusion[] {
	const [selector, allow] = args;
	// Declared inside: page.evaluate ships only this function's own source.
	const clippedByScroller = (el: Element, x: number, y: number): boolean => {
		for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
			const s = getComputedStyle(a);
			if (s.overflowX === "visible" && s.overflowY === "visible") continue;
			const r = a.getBoundingClientRect();
			if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true;
		}
		return false;
	};
	const selectorOf = (el: Element): string => {
		const cls =
			typeof el.className === "string" && el.className.trim()
				? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
				: "";
		return el.tagName.toLowerCase() + cls;
	};
	const vw = document.documentElement.clientWidth;
	const vh = document.documentElement.clientHeight;
	const seen = new Set<string>();
	const out: Occlusion[] = [];
	for (const el of Array.from(document.querySelectorAll(selector))) {
		const style = getComputedStyle(el);
		if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
		if (allow.some((s) => el.closest(s) !== null)) continue;
		const r = el.getBoundingClientRect();
		if (r.width < 4 || r.height < 4) continue;
		const cx = r.left + r.width / 2;
		const cy = r.top + r.height / 2;
		// Centre off-screen → below the fold / scrolled away, not occluded.
		if (cx < 0 || cy < 0 || cx > vw || cy > vh) continue;
		// Centre clipped by a scroller → scrolled out of it, the same concern.
		if (clippedByScroller(el, cx, cy)) continue;
		const hit = document.elementFromPoint(cx, cy);
		// Reachable when the topmost element at the centre IS the control or one
		// of its descendants; anything else painting there occludes it.
		if (!hit || el.contains(hit)) continue;
		const sel = selectorOf(el);
		const key = `${sel}→${selectorOf(hit)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ sel, text: (el.textContent ?? "").trim().slice(0, 40), by: selectorOf(hit) });
	}
	return out;
}

/**
 * Assert no interactive control is hidden behind another painted element (a
 * fixed nav/bar drawn on top). `selector` names the controls to check (default:
 * buttons + links + role=button); `allow` names containers whose controls are
 * intentionally covered. Leaves the same screenshot artifact as the others.
 */
export async function expectNoOccludedControls(
	page: Page,
	testInfo: TestInfo,
	selector = 'button, a[href], [role="button"]',
	allow: string[] = [],
): Promise<void> {
	await settleAndSnapshot(page, testInfo);

	const occluded = await page.evaluate(findOccludedControls, [selector, allow] as [string, string[]]);
	if (occluded.length === 0) return;
	const detail = occluded
		.map((o) => `  ${o.sel}${o.text ? ` "${o.text}"` : ""} — hidden behind ${o.by}`)
		.join("\n");
	throw new LayoutError(`Occluded interactive controls (${occluded.length}):\n${detail}`);
}

/**
 * The checker-checker. Life's "phone width" suite silently ran at 1280×720
 * for months because a device spread in the PROJECT `use` overrode the
 * global viewport — every assertion measured a desktop render while the
 * test titles said 390px. One spec per app calls this; if emulation ever
 * silently drops again, the whole suite fails loudly instead of lying.
 */
export async function expectViewportIsPhone(page: Page, width = 412): Promise<void> {
	const geo = await page.evaluate(() => ({
		// clientWidth, not innerWidth — innerWidth expands with overflowing
		// content under mobile emulation, and an app bug shouldn't read as a
		// broken test config.
		w: document.documentElement.clientWidth,
		touch: navigator.maxTouchPoints > 0,
	}));
	if (geo.w !== width) {
		throw new LayoutError(
			`viewport width is ${geo.w}, expected the phone's ${width} CSS px — the device preset was lost`,
		);
	}
	if (!geo.touch) throw new LayoutError("touch emulation is off — the device preset was lost");
}

/**
 * Assert the icon font face is present AND loaded, so `mat-icon` ligatures render as
 * glyphs rather than their literal fallback word. A `mat-icon` showing the text
 * "search" is the bug that shipped once when the wrong family was linked, and it also
 * reads as a text overlap against the field it sits in.
 *
 * ⚠ `document.fonts.check('24px "Material Icons"')` is NOT usable: it returns `true`
 * even when the family does not exist, there being nothing to load. This requires a
 * FontFace with that family in the set at `status === "loaded"`. Fonts load lazily once
 * a glyph uses them, so it polls until settled; a missing family never settles.
 */
export async function expectIconFontLoaded(page: Page, family = "Material Icons"): Promise<void> {
	const loaded = await page
		.waitForFunction(
			(fam) =>
				Array.from(document.fonts).some(
					(f) => f.family.replace(/['"]/g, "") === fam && f.status === "loaded",
				),
			family,
			{ timeout: 10_000 },
		)
		.then(() => true)
		.catch(() => false);
	if (!loaded) {
		throw new LayoutError(
			`the "${family}" font face never loaded — mat-icon will show ligature text`,
		);
	}
}

/**
 * A real finger flick up the screen via CDP touch events (touchStart → N
 * touchMoves → touchEnd), NOT a scrollTop/wheel shortcut — it proves the
 * gesture itself works. That distinction found a real bug: nested scrollers
 * in a bottom sheet each ate part of the swipe and the bottom was
 * unreachable, while element.scrollTop happily reached it.
 */
export async function swipeUp(
	page: Page,
	opts: { x?: number; from?: number; to?: number; steps?: number } = {},
): Promise<void> {
	const vp = page.viewportSize();
	const x = opts.x ?? Math.round((vp?.width ?? 412) / 2);
	const from = opts.from ?? Math.round((vp?.height ?? 915) * 0.85);
	const to = opts.to ?? Math.round((vp?.height ?? 915) * 0.15);
	const steps = opts.steps ?? 12;
	const touch = await page.context().newCDPSession(page);
	await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: from }] });
	for (let i = 1; i <= steps; i++) {
		const y = from + ((to - from) * i) / steps;
		await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
	}
	await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await touch.detach();
}

/**
 * Assert `target` can actually be reached by swiping: flick up (repeatedly,
 * bounded) until its bottom edge is inside the viewport, then require the
 * scroller (`scrollerSel`) to be clamped at or before its scroll end. Fails
 * when nested scrollers fight over the gesture or the target simply can't
 * come on-screen.
 */
export async function expectReachableByScroll(
	page: Page,
	target: Locator,
	scrollerSel: string,
	maxSwipes = 6,
): Promise<void> {
	for (let i = 0; i < maxSwipes; i++) {
		const visible = await target.evaluate(
			(el) => el.getBoundingClientRect().bottom <= window.innerHeight,
		);
		if (visible) break;
		await swipeUp(page);
		// Let scroll momentum settle before re-measuring.
		await page
			.locator(scrollerSel)
			.evaluate(
				(el) =>
					new Promise<void>((done) => {
						let last = el.scrollTop;
						const tick = () => {
							if (el.scrollTop === last) return done();
							last = el.scrollTop;
							requestAnimationFrame(tick);
						};
						requestAnimationFrame(tick);
					}),
			);
	}
	const onScreen = await target.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight);
	if (!onScreen) {
		throw new LayoutError(
			`target still below the fold after ${maxSwipes} swipes — is a nested scroller eating the gesture?`,
		);
	}
}

/** What a single canvas painted, and how legible it is against the page. */
export interface CanvasContrast {
	/** 0-based index among the canvases the selector matched. */
	index: number;
	/** Count of solidly-painted pixels (alpha > 200). */
	painted: number;
	/** Contrast of the brightest marks (90th percentile) against the backdrop. */
	ratio: number;
	/** The backdrop the marks were measured against, as rgb(). */
	backdrop: string;
}

/**
 * Measure, in the browser, how legible each canvas's marks are.
 *
 * Split out from the assertion so a spec can inspect the numbers, matching the
 * `findX` / `expectNoX` pairing the rest of this module uses.
 */
export function findCanvasContrast([selector, minAlpha]: [string, number]): CanvasContrast[] {
	const luminance = (r: number, g: number, b: number): number => {
		const channel = (v: number): number => {
			const s = v / 255;
			return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
	};
	const parse = (css: string): [number, number, number] | null => {
		const [r, g, b, alpha] = css.match(/[\d.]+/g)?.map(Number) ?? [];
		if (r === undefined || g === undefined || b === undefined) return null;
		// A fully transparent colour tells us nothing about what shows through.
		if (alpha === 0) return null;
		return [r, g, b];
	};
	/** The first opaque background painted behind `el` — NOT document.body,
	 *  which is transparent in several fleet apps and would score every mark
	 *  against black regardless of the real page colour. */
	const backdropOf = (el: Element): [number, number, number] => {
		for (let node: Element | null = el; node; node = node.parentElement) {
			const rgb = parse(getComputedStyle(node).backgroundColor);
			if (rgb) return rgb;
		}
		const root = parse(getComputedStyle(document.documentElement).backgroundColor);
		return root ?? [255, 255, 255];
	};

	const out: CanvasContrast[] = [];
	document.querySelectorAll(selector).forEach((el, index) => {
		if (!(el instanceof HTMLCanvasElement)) return;
		// A WebGL/2D-less canvas yields no 2D context; nothing to measure rather
		// than a failure to report.
		const ctx = el.getContext("2d");
		if (!ctx || el.width === 0 || el.height === 0) return;
		let data: Uint8ClampedArray;
		try {
			data = ctx.getImageData(0, 0, el.width, el.height).data;
		} catch {
			return; // tainted canvas — unreadable, not illegible
		}
		const [br, bg, bb] = backdropOf(el);
		const back = luminance(br, bg, bb);
		const ratios: number[] = [];
		for (let i = 0; i + 3 < data.length; i += 4) {
			const r = data[i];
			const g = data[i + 1];
			const b = data[i + 2];
			const alpha = data[i + 3];
			// The bound above makes a short read impossible; the check is what lets
			// the types say so. Without it `data[i + 3] < minAlpha` compared
			// `undefined`, which is false, and fed NaN into the luminance.
			if (r === undefined || g === undefined || b === undefined || alpha === undefined)
				continue;
			// Solidly painted pixels only — antialiased glyph edges and
			// deliberately faint strokes blend toward the backdrop by design and
			// would drag the measurement down.
			if (alpha < minAlpha) continue;
			const l = luminance(r, g, b);
			const [hi, lo] = l > back ? [l, back] : [back, l];
			ratios.push((hi + 0.05) / (lo + 0.05));
		}
		ratios.sort((a, b) => a - b);
		// floor(len * 0.9) < len for every len ≥ 1, so this misses only when
		// nothing was painted — which is the case the 0 is for.
		const p90 = ratios[Math.floor(ratios.length * 0.9)];
		out.push({
			index,
			painted: ratios.length,
			ratio: p90 ?? 0,
			backdrop: `rgb(${br}, ${bg}, ${bb})`,
		});
	});
	return out;
}

/**
 * Assert every canvas on the page painted marks that are actually visible
 * against the page behind them.
 *
 * ⚠ Canvas is the one place in an Angular app the stylesheet does not reach:
 * `ctx.fillStyle = <unparseable>` is ignored IN SILENCE, leaving the previous colour
 * (black, on a fresh context). Material's system tokens compute to
 * `light-dark(#1d1b1e, #e6e1e6)` — a CSS function no canvas can parse — so handing one
 * straight through paints black on a dark background with nothing reporting a problem.
 * dev-lint's DL-CANVAS-SYSTEM-TOKEN catches the known shape statically; this catches
 * the CLASS, whatever produced it, by reading the pixels — the layout checks measure
 * geometry, unit tests never rasterise, and the page is perfectly valid.
 *
 * ⚠ Call it under `page.emulateMedia({ colorScheme })` for BOTH schemes: the classic
 * form of this bug is invisible in light mode.
 */
export async function expectCanvasLegible(
	page: Page,
	testInfo: TestInfo,
	selector = "canvas",
	minRatio = 3,
	minPainted = 200,
): Promise<void> {
	await settleAndSnapshot(page, testInfo);

	const measured = await page.evaluate(findCanvasContrast, [selector, 200] as [string, number]);
	if (measured.length === 0) {
		throw new LayoutError(`no readable 2D canvas matched ${selector} — nothing was measured`);
	}
	const blank = measured.filter((c) => c.painted < minPainted);
	if (blank.length > 0) {
		const detail = blank.map((c) => `  ${selector}[${c.index}] — ${c.painted} solid px`).join("\n");
		throw new LayoutError(
			`Canvas painted (almost) nothing, so legibility cannot be judged ` +
				`(want > ${minPainted} solid px):\n${detail}\n` +
				`  If the canvas draws asynchronously, await its first frame before asserting.`,
		);
	}
	const faint = measured.filter((c) => c.ratio < minRatio);
	if (faint.length === 0) return;
	const detail = faint
		.map(
			(c) =>
				`  ${selector}[${c.index}] — brightest marks reach only ${c.ratio.toFixed(1)}:1 ` +
				`against ${c.backdrop} (${c.painted} solid px)`,
		)
		.join("\n");
	throw new LayoutError(
		`Canvas marks are illegible against the page (want ≥ ${minRatio}:1):\n${detail}\n` +
			`  A Material system token assigned to fillStyle is the usual cause — it computes to\n` +
			`  light-dark(...), canvas cannot parse it, and the assignment is silently ignored.`,
	);
}

/** A line of text ellipsized down to a fraction of what it says. */
export interface StarvedText {
	/** What is actually painted, ellipsis included. */
	shown: string;
	/** Fraction of the laid-out width that is visible, 0–1. */
	visible: number;
	/** Painted width and the width the text actually wants. */
	px: { shown: number; wanted: number };
	/** The element doing the truncating (tag + leading classes). */
	by: string;
}

/**
 * Runs in the browser. The failure class the other four cannot see: horizontally
 * ellipsized text starved down to almost nothing. Not an overlap, not overflow
 * (the row FITS — that is the point), and findClippedText reads only the top and
 * bottom edges. life shipped item names as "Milk (…" on a green gate.
 *
 * ⚠ Ellipsis is usually CORRECT, so this is a ratio, not a ban. A name losing its
 * tail is the feature working; one losing 70% of itself is a layout fault wearing
 * the feature's clothes. `minVisible` is where one becomes the other.
 *
 * `args` is [rootSel, minVisible, minChars, allow]. `minChars` skips short
 * strings, where the ratio is violent and the loss is not.
 *
 * ⚠ `allow` exempts BY SELECTOR, as findHorizontalOverflow's does, because some
 * truncation IS the design — life's rows starve their fact line so the expiry
 * keeps full width. Exempting it by name keeps the check on the title beside it,
 * which is the bug this exists for; switching the page off loses both.
 */
export function findStarvedText(args: [string | null, number, number, string[]]): StarvedText[] {
	const [rootSel, minVisible, minChars, allow] = args;
	const root = rootSel ? document.querySelector(rootSel) : document.body;
	if (!root) return [];
	const selectorOf = (el: Element): string => {
		const cls =
			typeof el.className === "string" && el.className.trim()
				? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
				: "";
		return el.tagName.toLowerCase() + cls;
	};
	const exempt = (el: Element): boolean => allow.some((sel) => el.closest(sel) !== null);
	const out: StarvedText[] = [];
	for (const el of Array.from(root.querySelectorAll("*"))) {
		const st = getComputedStyle(el);
		if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
		if (exempt(el)) continue;
		// Only elements that truncate: ellipsis (or a hard clip) on a single line.
		// A wrapping element does not hide anything horizontally.
		if (st.whiteSpace !== "nowrap" && st.whiteSpace !== "pre") continue;
		if (st.overflowX !== "hidden" && st.overflowX !== "clip") continue;
		const text = (el.textContent ?? "").trim();
		if (text.length < minChars) continue;
		// Own text only. A nowrap ancestor wrapping a nowrap child would otherwise
		// be reported twice, and the outer report names the wrong element.
		const ownText = Array.from(el.childNodes).some(
			(n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "",
		);
		if (!ownText) continue;
		const e = el as HTMLElement;
		const wanted = e.scrollWidth;
		const shown = e.clientWidth;
		if (wanted <= shown + 1 || wanted === 0) continue;
		const visible = shown / wanted;
		if (visible >= minVisible) continue;
		out.push({
			shown: text.slice(0, 40),
			visible,
			px: { shown, wanted },
			by: selectorOf(el),
		});
	}
	return out;
}

/**
 * Assert no text is ellipsized below `minVisible` of what it says.
 *
 * ⚠ Opt-in, and not part of any app's gate by default: the right threshold is a
 * per-screen judgement, and a dense list that truncates on purpose is not broken.
 * Point it at a container you have decided should be readable in full.
 */
export async function expectNoStarvedText(
	page: Page,
	testInfo: TestInfo,
	rootSel: string | null = null,
	allow: string[] = [],
	minVisible = 0.5,
	minChars = 8,
): Promise<void> {
	await settleAndSnapshot(page, testInfo);
	const starved = await page.evaluate(findStarvedText, [rootSel, minVisible, minChars, allow] as [
		string | null,
		number,
		number,
		string[],
	]);
	if (starved.length === 0) return;
	const detail = starved
		.map(
			(s) =>
				`  "${s.shown}" — only ${(s.visible * 100).toFixed(0)}% shown ` +
				`(${s.px.shown}px of ${s.px.wanted}px) in ${s.by}`,
		)
		.join("\n");
	throw new LayoutError(
		`Text ellipsized below ${(minVisible * 100).toFixed(0)}% of itself (${starved.length}):\n${detail}\n` +
			`  Usually something beside it is taking the width — a trailing icon, a pill, an avatar.`,
	);
}

/*
 * Checks an app's phone suite runs against its own `@xinutec/ui-scaffold`
 * wiring, which the scaffold's tests cannot see: that a screen whose route
 * declares up leads with the arrow, and that back closes an overlay rather than
 * leaving the screen under it.
 */

/** The overlays Material draws: a bottom sheet or a dialog. */
const OVERLAY = "mat-bottom-sheet-container, mat-dialog-container";

/**
 * Call on a screen whose route declares up: the bar's leading icon is
 * `arrow_back`, and its heading names the screen. A page that never calls
 * `scaffoldTitle` leaves the arrow beside an empty heading.
 */
export async function expectUpInTheBar(page: Page): Promise<void> {
	await page.locator("ui-scaffold mat-toolbar").waitFor();
	const icon = "ui-scaffold mat-toolbar > button:first-child mat-icon";
	// Waited for, like the name: after an in-app navigation the URL can change
	// before the bar has drawn the new screen's arrow.
	await page
		.waitForFunction((sel) => document.querySelector(sel)?.textContent?.trim() === "arrow_back", icon, {
			timeout: 5_000,
		})
		// dev-lint: allow-ignored-error a timeout here is fine: the assertion below reports what the bar drew
		.catch(() => undefined);
	const leading = await page.evaluate((sel) => document.querySelector(sel)?.textContent?.trim() ?? null, icon);
	if (leading !== "arrow_back") {
		throw new LayoutError(
			`the bar leads with ${leading === null ? "no icon button" : `"${leading}"`}, not arrow_back — does the route declare up?`,
		);
	}
	// A name can arrive after a request, so it is waited for.
	const named = await page
		.waitForFunction(() => (document.querySelector("ui-scaffold h1")?.textContent?.trim() ?? "") !== "", null, {
			timeout: 5_000,
		})
		.then(() => true)
		.catch(() => false);
	if (!named) throw new LayoutError("the bar's heading is empty — does the page call scaffoldTitle?");
}

/**
 * Open `url` as the first screen and press back: it must land where the bar's
 * arrow goes. A link, a reload or the Android wrapper reopening the last page
 * all start the app on a screen with nothing beneath it in history, so unless
 * the scaffold puts up there, back leaves the app. A screen with no arrow has
 * nothing to check. Run it on a fresh page: earlier history would be gone back to.
 */
export async function expectBackGoesUp(page: Page, url: string): Promise<void> {
	await page.goto(url);
	await page.locator("ui-scaffold mat-toolbar").waitFor();
	const icon = "ui-scaffold mat-toolbar > button:first-child mat-icon";
	// A top screen may have no leading button at all; the arrow can be drawn a moment after the bar.
	const up = await page
		.waitForFunction((sel) => document.querySelector(sel)?.textContent?.trim() === "arrow_back", icon, {
			timeout: 2_000,
		})
		.then(() => true)
		.catch(() => false);
	if (!up) return;

	const here = page.url();
	const origin = new URL(here).origin;
	const where = (at: string): string => {
		const u = new URL(at);
		return u.origin === origin ? `${u.pathname}${u.search}` : at;
	};
	// As the Android shell goes back: WebView's own back skips an entry the page
	// added before the user touched it, so the shell asks the page and calls
	// `history.back()`. Playwright's `goBack` would not skip it, and so would pass
	// where a phone leaves the app.
	const beneath = await page.evaluate(
		() => (globalThis as { xinutecUpBeneath?: () => unknown }).xinutecUpBeneath?.() === true,
	);
	if (!beneath) {
		throw new LayoutError(
			`back from ${where(here)} as the first screen leaves the app on a phone: the page does not say up is beneath it (xinutecUpBeneath), so the Android shell has nowhere to go`,
		);
	}
	await page.evaluate(() => history.back());
	await page
		.waitForURL((u) => u.href !== here, { timeout: 5_000 })
		// dev-lint: allow-ignored-error a timeout here is fine: the check below reports back going nowhere
		.catch(() => undefined);
	const back = page.url();
	if (back === here) throw new LayoutError(`back from ${where(here)} as the first screen went nowhere`);
	if (new URL(back).origin !== origin) {
		throw new LayoutError(
			`back from ${where(here)} as the first screen left the app (to ${back}): nothing is beneath it — does the scaffold put up there?`,
		);
	}

	await page.goto(url);
	await page.locator(icon).first().click();
	await page.waitForURL((u) => u.href !== url, { timeout: 5_000 });
	const arrow = page.url();
	if (where(back) !== where(arrow)) {
		throw new LayoutError(`back from ${where(here)} as the first screen went to ${where(back)}, but the arrow goes to ${where(arrow)}`);
	}
}

/**
 * `open` opens a sheet or a dialog; back must close it and leave the URL as it
 * was. An overlay opened without `Sheets`/`Dialogs` has no history entry of its
 * own, so back leaves the screen and takes the overlay with it.
 */
export async function expectBackClosesOverlay(page: Page, open: () => Promise<void>): Promise<void> {
	const before = page.url();
	await open();
	await page.locator(OVERLAY).first().waitFor();
	await page.goBack();
	const closed = await page
		.waitForFunction((sel) => document.querySelector(sel) === null, OVERLAY, { timeout: 5_000 })
		.then(() => true)
		.catch(() => false);
	if (page.url() !== before) {
		throw new LayoutError(`back left the screen: ${before} became ${page.url()} — was the overlay opened without Sheets or Dialogs?`);
	}
	if (!closed) throw new LayoutError("back did not close the overlay");
}

/*
 * A deploy that removed the bundle an old index names. A service worker can serve
 * an index from a version whose `main-*.js` the server no longer holds, and then
 * Angular never starts: the screen stays blank, and the app's own recovery
 * (`sw-updates`) cannot run, because it lives in the bundle that is missing. So
 * the recovery is inline in each app's `index.html`, in `<head>`, before any
 * bundle, and this is its text. `expectRecoversFromMissingBundle` is the check.
 */

/**
 * The inline script every service-worker app carries in `index.html`'s `<head>`.
 *
 * When `main-*.js` fails to load it unregisters the service worker, deletes
 * ngsw's caches (which hold its version state, so a new registration could bring
 * the broken version back) and reloads. At most once a minute, so a bundle that
 * is really gone cannot loop the page; if `sessionStorage` cannot be used it does
 * nothing rather than risk a loop.
 */
export const MISSING_BUNDLE_RECOVERY = `<script>
  // A deploy removed the bundle this page names: see @xinutec/ui-harness,
  // MISSING_BUNDLE_RECOVERY. Drop the service worker and its caches, and reload.
  addEventListener('error', function (e) {
    var s = e.target;
    if (!(s instanceof HTMLScriptElement) || !/\\/main-[^/]*\\.js$/.test(s.src)) return;
    try {
      var last = Number(sessionStorage.getItem('missing-bundle-reload')) || 0;
      if (Date.now() - last < 60000) return;
      sessionStorage.setItem('missing-bundle-reload', String(Date.now()));
    } catch (_) {
      return;
    }
    var sw = navigator.serviceWorker;
    Promise.all([
      sw && sw.getRegistrations().then(function (all) {
        return Promise.all(all.map(function (r) { return r.unregister(); }));
      }),
      window.caches && caches.keys().then(function (keys) {
        return Promise.all(keys.filter(function (k) { return k.indexOf('ngsw:') === 0; })
          .map(function (k) { return caches.delete(k); }));
      }),
    ]).finally(function () { location.reload(); });
  }, true);
</script>`;

/**
 * The app at `url` starts even when its `main-*.js` fails once, which is what a
 * page carrying {@link MISSING_BUNDLE_RECOVERY} does and a page without it does
 * not: the first load's bundle is answered with a 404, and the app must reload
 * and draw `ready` (a selector only a started app renders).
 */
export async function expectRecoversFromMissingBundle(page: Page, url: string, ready: string): Promise<void> {
	let asked = 0;
	await page.route(/\/main-[^/]*\.js(\?.*)?$/, (route) => {
		asked += 1;
		return asked === 1 ? route.fulfill({ status: 404, body: "" }) : route.fallback();
	});
	await page.goto(url);
	const started = await page
		.locator(ready)
		.first()
		.waitFor({ timeout: 15_000 })
		.then(() => true)
		.catch(() => false);
	await page.unroute(/\/main-[^/]*\.js(\?.*)?$/);
	// Otherwise it passed without testing anything: a service worker already in
	// control answers the bundle from its cache, where no route can see it.
	if (started && asked < 2) {
		throw new LayoutError(
			`main-*.js was requested ${asked} time(s), not refused and then fetched again — was it served by a service worker already in control?`,
		);
	}
	if (!started) {
		throw new LayoutError(
			`the app never started after its bundle failed to load once (${asked} request(s) for main-*.js) — is MISSING_BUNDLE_RECOVERY in index.html's <head>?`,
		);
	}
}
