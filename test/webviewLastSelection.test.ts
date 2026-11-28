// @vitest-environment happy-dom
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { bootWebview } from './webviewHarness';

/**
 * The port and baud rate keep the LAST selection: the host persists the last
 * successfully opened port (serialLens.lastPort) and the recent baud list's
 * head is the last rate actually used — both ride into the webview on ready,
 * and every freshly built start surface (the empty-state stub, a menu start,
 * a stub rebuilt after the last pane closes) preselects them.
 */

let posted: unknown[];
let tick: () => Promise<void>;
let fire: (data: unknown) => void;

const S = { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' };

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

const stubSelect = () => document.querySelector('.pane.empty .ph-port') as HTMLSelectElement;
const stubBaud = () => document.querySelector('.pane.empty .ph-baud') as HTMLInputElement;

describe('last selection seeds every fresh start surface', () => {
  it('the boot messages preselect the persisted port and last-used baud on the stub', async () => {
    // Boot order: the port list, then the persisted memories.
    fire({ type: 'ports', ports: [{ path: 'COM7' }, { path: 'COM10' }] });
    fire({ type: 'recentBauds', values: [9600, 115200] });
    fire({ type: 'lastPort', port: 'COM7' });
    await tick();

    expect(stubSelect().value).toBe('COM7');
    expect(stubBaud().value).toBe('9600');
  });

  it('a stub rebuilt after the last pane closes keeps both seeds', async () => {
    fire({ type: 'ports', ports: [{ path: 'COM7' }, { path: 'COM10' }] });
    fire({ type: 'recentBauds', values: [9600, 115200] });
    fire({ type: 'lastPort', port: 'COM7' });
    await tick();

    // Open a real pane on the SAME persisted port, then close it: closing
    // re-selects that pane's port (the most recent choice wins), and the
    // rebuilt empty surface is the next start surface.
    fire({ type: 'sessionCreated', sessionId: 1, kind: 'port', title: 'COM7', state: 'connected', settings: { ...S } });
    await tick();
    expect(document.querySelector('.pane.empty')).toBeNull();
    (document.querySelector('.pane:not(.empty) .pane-close') as HTMLElement).click();
    await tick();

    expect(document.querySelector('.pane.empty')).toBeTruthy();
    expect(stubSelect().value).toBe('COM7');
    expect(stubBaud().value).toBe('9600');
  });

  it('the stub’s ▶ starts the preselected port with the last-used baud', async () => {
    fire({ type: 'ports', ports: [{ path: 'COM7' }, { path: 'COM10' }] });
    fire({ type: 'recentBauds', values: [9600, 115200] });
    fire({ type: 'lastPort', port: 'COM7' });
    await tick();

    (document.querySelector('.pane.empty .start-stop') as HTMLButtonElement).click();
    await tick();

    const connect = [...posted].reverse().find((m) => (m as { type: string }).type === 'connect') as
      | { baudRate: number; port: string }
      | undefined;
    expect(connect?.port).toBe('COM7');
    expect(connect?.baudRate).toBe(9600);
  });
});
