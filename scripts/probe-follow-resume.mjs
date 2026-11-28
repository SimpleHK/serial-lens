#!/usr/bin/env node
// Feedback loop for: "user stops the auto-scroll (lock), scrolls
// back to the bottom — auto-follow sometimes does not resume."
//
// Boots the REAL webview bundle (webview-preview.mjs) in a HEADED Chrome
// window (headless rAF stalls — see perf-probe.mjs header), drives the user's
// exact sequence per scene, and reports which scenes fail to re-latch follow.
// Also measures WHEN Chrome dispatches the scroll event after a JS scrollTop
// write: the webview's `programmatic` flag only works if that dispatch is
// synchronous with the write.
//
//   node scripts/probe-follow-resume.mjs [outJson]
import { spawn, execSync } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

// Unique port per run: preview.kill() can leave a stale listener behind on
// Windows; a fresh port sidesteps whatever zombie owns the old one.
const PREVIEW_PORT = 8300 + (process.pid % 200);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = resolve(process.argv[2] ?? '.frames/follow-resume-report.json');

class Cdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : res(msg.result);
      }
    });
  }
  static connect(url) {
    return new Promise((res, rej) => {
      const ws = new WebSocket(url);
      ws.once('open', () => res(new Cdp(ws)));
      ws.once('error', rej);
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
}

const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    try { return await fn(); } catch (e) {
      if (Date.now() > end) throw new Error(`timeout ${what}: ${e.message}`);
      await sleep(200);
    }
  }
};

// ---------------------------------------------------------------- page side
const BOOT = `
  window.H = (m) => __host(m);
  window.__errs = [];
  window.addEventListener('error', (e) => window.__errs.push('err: ' + (e.message || String(e.error)) + ' @' + (e.filename || '') + ':' + (e.lineno || 0)));
  window.addEventListener('unhandledrejection', (e) => window.__errs.push('rej: ' + String(e.reason)));
  // instrument: every scrollTop write to a .pane-log, with the
  // JS stack that made it, plus every scroll event on it (capture phase —
  // scroll does not bubble but capture listeners on ancestors still see it).
  window.__wl = []; // writes
  window.__el = []; // events
  window.__t0 = performance.now();
  const __dsc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get() { return __dsc.get.call(this); },
    set(v) {
      const from = __dsc.get.call(this);
      __dsc.set.call(this, v);
      if (this.classList && this.classList.contains('pane-log')) {
        window.__wl.push({
          t: Math.round(performance.now() - window.__t0),
          from: Math.round(from), to: Math.round(__dsc.get.call(this)),
          sh: this.scrollHeight, ch: this.clientHeight,
          stack: (new Error().stack || '').split('\\n').slice(2, 5).join(' | ').replace(/:\\d+:\\d+/g, '').slice(0, 220),
        });
      }
    },
  });
  document.addEventListener('scroll', (e) => {
    const t = e.target;
    if (t && t.classList && t.classList.contains('pane-log')) {
      window.__el.push({
        t: Math.round(performance.now() - window.__t0),
        st: Math.round(t.scrollTop), sh: t.scrollHeight, ch: t.clientHeight,
      });
    }
  }, true);

  window.paneInfo = () => {
    const log = document.querySelector('.pane-log');
    if (!log) return null;
    const follow = !!document.querySelector('button[title^="Viewport follows"]');
    const locked = !!document.querySelector('button[title^="Scroll locked"]');
    return {
      dist: Math.round(log.scrollHeight - log.scrollTop - log.clientHeight),
      sh: log.scrollHeight, st: Math.round(log.scrollTop), ch: log.clientHeight,
      state: follow ? 'follow' : (locked ? 'locked' : '?'),
      rows: document.querySelectorAll('.row-line').length,
    };
  };
  window.bottom = () => {
    const l = document.querySelector('.pane-log');
    return l.scrollHeight - l.clientHeight;
  };
  // A user scroll: the page's programmatic flag is false, so the webview
  // treats this exactly like wheel/drag input.
  window.userScroll = (px) => { document.querySelector('.pane-log').scrollTop = Math.round(px); };
  window.flood = (ms, per, tick) => {
    let k = 900000;
    const t = setInterval(() => {
      const lines = [];
      for (let i = 0; i < per; i++) lines.push('flood ' + (k++) + ' sensor poll ok value=' + (k % 97));
      H({ type: 'append', sessionId: 1, dropCount: 0, lines });
    }, tick);
    setTimeout(() => clearInterval(t), ms);
    return ms;
  };
  window.startSampler = () => {
    window.__tl = [];
    window.__t0 = performance.now();
    window.__sampler = setInterval(() => {
      const p = paneInfo();
      if (p) window.__tl.push({ t: Math.round(performance.now() - window.__t0), ...p });
    }, 40);
  };
  window.stopSampler = () => { clearInterval(window.__sampler); return window.__tl; };
  // Platform truth: when does the scroll event for a JS scrollTop write fire?
  window.scrollEventTiming = () => {
    const c = document.createElement('div');
    c.style.cssText = 'position:fixed;top:0;left:-200px;width:100px;height:100px;overflow:auto';
    c.innerHTML = '<div style="height:1000px"></div>';
    document.body.appendChild(c);
    let when = null;
    c.addEventListener('scroll', () => { when = when ?? 'sync'; }, { once: true });
    c.scrollTop = 50;
    return Promise.resolve().then(() => {
      if (when) { c.remove(); return 'sync'; }
      return new Promise((r) => requestAnimationFrame(() => r(when ?? 'frame')))
        .then((v) => { c.remove(); return v; });
    });
  };
`;

const S = "{ baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' }";

async function main() {
  const repo = resolve(import.meta.dirname, '..');
  mkdirSync(join(repo, '.frames'), { recursive: true });
  rmSync(join(repo, '.frames', '.follow-profile'), { recursive: true, force: true });
  const preview = spawn(process.execPath, ['scripts/webview-preview.mjs', String(PREVIEW_PORT)], { cwd: repo, stdio: 'pipe' });
  const chrome = spawn(CHROME, [
    '--remote-debugging-port=0',
    `--user-data-dir=${join(repo, '.frames', '.follow-profile')}`,
    '--no-first-run', '--window-size=1280,900', '--window-position=40,40',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let chromePid = chrome.pid;

  let cdp;
  const report = {};
  try {
    await until(async () => {
      const r = await fetch(`http://127.0.0.1:${PREVIEW_PORT}/`);
      if (!r.ok) throw new Error('preview not ok');
    }, 20000, 'preview server');
    const { wsUrl } = await until(async () => {
      const buf = chrome.stderr.read();
      const text = buf ? buf.toString() : '';
      const m = text.match(/ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[^\s]+/);
      if (!m) throw new Error('devtools not announced yet');
      return { wsUrl: m[0] };
    }, 20000, 'chrome devtools endpoint');

    cdp = await Cdp.connect(wsUrl);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    const ev = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page error');
      return r.result?.value;
    };
    await cdp.send('Page.enable', {}, sessionId);

    const loadPage = async () => {
      // The preview server rebuilds /main.js per request; a flaky build or a
      // raced fetch leaves the page WITHOUT the client script (readyState
      // still goes complete — the stub markup is static). The trustworthy
      // gate is the webview's own handshake: `ready` posted ⇒ the message
      // listener (registered earlier in the bundle) is live.
      for (let attempt = 1; attempt <= 4; attempt++) {
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PREVIEW_PORT}/` }, sessionId);
        const ok = await until(async () => {
          try {
            return (await ev('document.readyState === "complete" && typeof H === "undefined" && (window.__posted || []).length >= 1')) === true;
          } catch { return false; }
        }, 15000, 'monitor page ready').catch(() => false);
        if (ok) return;
        const diag = await ev(`JSON.stringify({
          rs: document.readyState,
          posted: (window.__posted || []).length,
          res: performance.getEntriesByType('resource').map((r) => (r.name.split('/').pop() || '') + ':' + (r.responseStatus ?? '?')).join(','),
        })`).catch(() => 'ev-failed');
        console.error(`[fres] load attempt ${attempt} failed: ${diag}`);
      }
      throw new Error('monitor page never became ready');
    };

    // Each scene starts from the empty surface: close every live pane, then
    // create a fresh one — no re-navigation, so one flake point total.
    const ensurePane = async () => {
      await ev(`(window.__posted || []).length; // context liveness
        [...document.querySelectorAll('.pane:not(.empty) .pane-close')].forEach((b) => b.click());`);
      await sleep(250);
      const boot = await ev(`(async () => {
        const out = { steps: [], readyBefore: (window.__posted || []).map((m) => m.type) };
        const step = (name, fn) => { try { fn(); out.steps.push(name + ':ok'); } catch (e) { out.steps.push(name + ':THREW ' + e.message); } };
        step('ports', () => H({ type: 'ports', ports: [{ path: 'COM10' }] }));
        step('created', () => H({ type: 'sessionCreated', sessionId: 1, kind: 'port', title: 'COM10', state: 'connected', settings: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' } }));
        out.paneClassSync = document.querySelector('.pane')?.className ?? null;
        step('append', () => H({ type: 'append', sessionId: 1, dropCount: 0, lines: ['sanity row'] }));
        await new Promise((r) => setTimeout(r, 350));
        out.rows = document.querySelectorAll('.row-line').length;
        out.paneClassFinal = document.querySelector('.pane')?.className ?? null;
        return out;
      })()`);
      console.error(`[fres] boot: ${JSON.stringify(boot)}`);
      if (!boot.rows) throw new Error('sanity failed: 0 rows after append — ' + JSON.stringify(boot));
    };

    // --- platform truth: scroll event dispatch timing ----------------------
    await loadPage(); await ev(BOOT); await ensurePane();
    report.scrollEventTiming = await ev('scrollEventTiming()');
    console.error(`[fres] scroll event after JS write: ${report.scrollEventTiming}`);

    // --- S0 baseline: does plain follow survive a flood? -------------------
    await ensurePane();
    await ev('startSampler()');
    await ev('flood(1500, 24, 16)'); // heavy: 1500 lines/s
    await sleep(1900);
    const s0tl = await ev('stopSampler()');
    const s0end = s0tl[s0tl.length - 1];
    report.s0_baseline = {
      final: s0end,
      followed: s0end.dist < 60 && s0end.state === 'follow',
      statesSeen: [...new Set(s0tl.map((p) => p.state))],
    };
    console.error(`[fres] S0 baseline: dist=${s0end.dist} state=${s0end.state} states=${report.s0_baseline.statesSeen}`);
    // dump writes/events around the moment it first locked
    const firstLock = s0tl.find((p) => p.state === 'locked');
    if (firstLock) {
      const t0 = Math.max(0, firstLock.t - 250);
      const t1 = firstLock.t + 150;
      report.s0_baseline.lockWindow = { from: t0, to: t1 };
      report.s0_baseline.writesAroundLock = (await ev('window.__wl')).filter((w) => w.t >= t0 && w.t <= t1).slice(0, 60);
      report.s0_baseline.eventsAroundLock = (await ev('window.__el')).filter((w) => w.t >= t0 && w.t <= t1).slice(0, 60);
      report.s0_baseline.firstWrites = (await ev('window.__wl')).slice(0, 15);
      console.error(`[fres] S0 first locked sample at t=${firstLock.t}ms; dump in report`);
    }

    // --- scene runner: lock, return to bottom, watch whether follow resumes
    // floodActive: flood keeps running through the whole sequence.
    // landShort: 0 = user lands exactly at the bottom; N = lands N px short.
    const scene = async (name, { floodActive, landShort }) => {
      await ensurePane();
      await ev('startSampler()');
      const ms = 1400;
      let afterLock, afterReturn;
      if (floodActive) {
        const FLOOD_MS = 2600;
        ev(`flood(${FLOOD_MS}, 24, 16)`); // not awaited: we interleave
        await sleep(400); // flood running
        await ev('userScroll(0)'); // user stops the auto-scroll
        await sleep(160);
        afterLock = await ev('paneInfo()');
        await sleep(240);
        await ev(`userScroll(bottom() - ${landShort})`); // user returns to the bottom
        await sleep(200);
        afterReturn = await ev('paneInfo()');
        await sleep(FLOOD_MS); // flood ends; catch-up would converge
      } else {
        await ev(`flood(${ms}, 24, 16)`); // fill while following
        await sleep(ms + 500); // flood over, catch-up settled
        await ev('userScroll(0)'); // user stops the auto-scroll
        await sleep(160);
        afterLock = await ev('paneInfo()');
        await sleep(240);
        await ev(`userScroll(bottom() - ${landShort})`); // user returns to the bottom
        await sleep(200);
        afterReturn = await ev('paneInfo()');
        await ev(`flood(${ms}, 24, 16)`); // NEW data arrives later — must resume
        await sleep(ms + 400); // let the flood END, then the catch-up converge
      }
      await sleep(700);
      const tl = await ev('stopSampler()');
      const end = tl[tl.length - 1];
      const states = [...new Set(tl.map((p) => p.state))];
      report[name] = {
        afterLock, afterReturn, final: end, states,
        resumed: end.state === 'follow' && end.dist < 80,
      };
      console.error(`[fres] ${name}: afterLock=${afterLock.state} afterReturn=${afterReturn.state} final dist=${end.dist} state=${end.state} -> ${report[name].resumed ? 'RESUMED' : 'NOT RESUMED'}`);
    };

    await scene('s1_floodPaused_returnExact', { floodActive: false, landShort: 0 });
    await scene('s2_floodActive_returnExact', { floodActive: true, landShort: 0 });
    await scene('s3_floodActive_return60Short', { floodActive: true, landShort: 60 });
    await scene('s4_floodActive_return30Short', { floodActive: true, landShort: 30 });

    writeFileSync(OUT, JSON.stringify(report, null, 2));
    console.error(`[fres] report -> ${OUT}`);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    cdp?.close();
    try { execSync(`taskkill /PID ${chromePid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ }
    preview.kill();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
