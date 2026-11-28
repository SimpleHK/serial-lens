// @vitest-environment happy-dom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { bootWebview } from './webviewHarness';

/**
 * Chrome dispatches an element's scroll event about a FRAME after the write
 * that caused it (probe scripts/probe-follow-resume.mjs: catch-up write at
 * t=35ms, its echo at t=45ms, flag already false). Any synchronous
 * around-the-write flag is therefore already cleared when the echo arrives,
 * so the catch-up's own echo used to trip Follow→locked and the pane
 * SELF-LOCKED under a flood — and a user's return to the bottom could not
 * re-latch because batches grew scrollHeight while the event was in flight.
 * User symptom: stop the auto-scroll, scroll back to the bottom, follow does
 * not resume.
 *
 * This suite stubs scroll geometry with Chrome's ordering AND real DOM
 * semantics: every scrollTop write dispatches its scroll event on a LATER
 * task (the browser runs scroll steps before the frame's rAF), and
 * scrollHeight is derived from the live DOM — spacers plus mounted rows —
 * so it grows exactly when a render lands, never when the append fires.
 * Pinned semantics:
 *   - the catch-up's echoes never lock the pane (follow survives a flood)
 *   - a USER scroll away from the bottom still locks instantly
 *   - scrolling back to the bottom re-latches follow even when a batch
 *     landed while the event was in flight (the pane re-aims at the bottom
 *     the user actually saw — the last rendered frame's)
 */

let posted: unknown[];
let tick: () => Promise<void>;
let fire: (data: unknown) => void;

const S = { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' };
const ROW_H = 20;
const CLIENT_H = 300;

beforeAll(async () => {
  ({ fire, tick, posted } = await bootWebview());
});

afterEach(async () => {
  for (let guard = 0; guard < 12; guard++) {
    const closer = document.querySelector('.pane:not(.empty) .pane-close') as HTMLElement | null;
    if (!closer) break;
    closer.click();
  }
  await tick();
  posted.length = 0;
});

// -- scroll geometry: Chrome's echo ordering, real DOM growth -------------------
const scrollPos = new WeakMap<HTMLElement, number>();

const stubLayout = () => {
  for (const el of Array.from(document.querySelectorAll('.pane-log')) as HTMLElement[]) {
    if (scrollPos.has(el)) continue; // already stubbed
    scrollPos.set(el, 0);
    // Virtualized height = top spacer + mounted rows + bottom spacer — grows
    // only when a render swaps the DOM, like a real browser's layout.
    Object.defineProperty(el, 'scrollHeight', {
      configurable: true,
      get: () => {
        const kids = Array.from(el.children) as HTMLElement[];
        if (kids.length === 0) {
          return 0;
        }
        const top = parseFloat(kids[0].style.height) || 0;
        const bottom = parseFloat(kids[kids.length - 1].style.height) || 0;
        let rows = 0;
        for (const k of kids) {
          if (k.classList.contains('row-line')) {
            rows++;
          }
        }
        return top + rows * ROW_H + bottom;
      },
    });
    Object.defineProperty(el, 'clientHeight', {
      configurable: true,
      get: () => CLIENT_H,
    });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => scrollPos.get(el) ?? 0,
      set: (v: number) => {
        const max = Math.max(0, el.scrollHeight - CLIENT_H);
        scrollPos.set(el, Math.max(0, Math.min(v, max)));
        // Chrome ordering: the scroll event is NOT part of the write — it
        // lands on a later task (scroll steps run before the frame's rAF).
        setTimeout(() => el.dispatchEvent(new Event('scroll')), 0);
      },
    });
  }
};

/** A user scroll: the compositor applies the position immediately and the
 * event fires before the next frame's rAF callbacks (scroll steps run
 * first) — so the user's event must land BEFORE any pending animation
 * write. The animation's OWN echoes stay async below; that is the ordering
 * this suite exists to pin. */
const userScrollTo = (el: HTMLElement, px: number) => {
  const max = Math.max(0, el.scrollHeight - CLIENT_H);
  scrollPos.set(el, Math.max(0, Math.min(px, max)));
  el.dispatchEvent(new Event('scroll'));
};

const logOf = () => document.querySelector('.pane:not(.empty) .pane-log') as HTMLElement;
const isFollow = () => !!document.querySelector('button[title^="Viewport follows"]');
const isLocked = () => !!document.querySelector('button[title^="Scroll locked"]');
const atBottom = (el: HTMLElement) =>
  el.scrollHeight - el.scrollTop - el.clientHeight < 2;

async function openPane(id: number) {
  fire({ type: 'ports', ports: [{ path: 'COM10' }] });
  fire({ type: 'sessionCreated', sessionId: id, kind: 'port', title: 'COM10', state: 'connected', settings: { ...S } });
  await tick();
  stubLayout();
}

const appendLines = async (id: number, n: number) => {
  fire({ type: 'append', sessionId: id, dropCount: 0, lines: Array.from({ length: n }, (_, i) => `l-${i}`) });
  await tick(); // the render lands; scrollHeight grows with it
};

async function settle(el: HTMLElement, maxFrames = 80) {
  for (let i = 0; i < maxFrames; i++) {
    await tick();
    if (atBottom(el)) return true;
  }
  if (!atBottom(el)) {
    // Timer clustering varies how many frames a tick advances; when the
    // catch-up stalls, dump the state instead of failing opaquely.
    throw new Error('settle: STATE ' + JSON.stringify({
      st: el.scrollTop, sh: el.scrollHeight,
      dist: el.scrollHeight - el.scrollTop - el.clientHeight,
      follow: !!document.querySelector('button[title^="Viewport follows"]'),
      locked: !!document.querySelector('button[title^="Scroll locked"]'),
    }));
  }
  return true;
}

describe('scroll echoes (async dispatch) must not break follow', () => {
  it('a flood cannot lock the pane — the catch-up echoes are filtered', async () => {
    await openPane(1);
    await appendLines(1, 120);
    expect(await settle(logOf())).toBe(true);
    expect(isFollow()).toBe(true);
    // More rounds on the same pane: follow must SURVIVE sustained streaming.
    for (let round = 0; round < 3; round++) {
      await appendLines(1, 60);
      expect(await settle(logOf())).toBe(true);
      expect(isFollow()).toBe(true);
    }
  });

  it('a USER scroll away still locks instantly, mid-catch-up', async () => {
    await openPane(2);
    await appendLines(2, 120);
    const el = logOf();
    userScrollTo(el, 0); // user grabs the scrollbar while the catch-up runs
    await tick();
    expect(isLocked()).toBe(true);
    // A flood while locked must not drag the viewport.
    const frozen = el.scrollTop;
    await appendLines(2, 30);
    expect(el.scrollTop).toBe(frozen);
    expect(isLocked()).toBe(true);
  });

  it('scrolling back to the bottom re-latches follow even with a batch in flight', async () => {
    await openPane(3);
    await appendLines(3, 40);
    const el = logOf();
    expect(await settle(el)).toBe(true);

    // The user locks, then returns to the bottom of what they SAW. A batch
    // renders before their scroll event dispatches, so the event evaluates
    // against a bottom that has moved — the re-latch must aim at the bottom
    // of the last rendered frame, not the (now grown) current one.
    userScrollTo(el, 0); // user stops the auto-scroll
    await tick();
    expect(isLocked()).toBe(true);
    const seenBottom = el.scrollHeight - CLIENT_H;
    await appendLines(3, 24); // batch renders; the bottom the user saw is behind us
    userScrollTo(el, seenBottom); // user reaches the bottom they saw
    await tick();
    expect(isFollow()).toBe(true); // re-latched despite the in-flight growth
    // And following continues from there.
    await appendLines(3, 30);
    expect(await settle(el)).toBe(true);
    expect(atBottom(el)).toBe(true);
  });
});
