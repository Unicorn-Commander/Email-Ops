import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');
let SchedulePicker: typeof import('./SchedulePicker').SchedulePicker;
before(async () => {
  testing = await import('@testing-library/react');
  SchedulePicker = (await import('./SchedulePicker')).SchedulePicker;
});

afterEach(() => testing.cleanup());

describe('send-time picker surfaces', () => {
  it('shows the timezone for compose and approval labels and blocks a past custom time', () => {
    const { fireEvent, render, screen } = testing;
    const picked: Date[] = [];
    render(
      <>
        <SchedulePicker onPick={(at) => picked.push(at)} />
        <SchedulePicker triggerLabel="Approve and send at..." onPick={(at) => picked.push(at)} />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send later' }));
    assert.match(screen.getByRole('menu', { name: 'Send later' }).textContent ?? '', /in .+/);
    fireEvent.change(screen.getByLabelText('Pick a time'), { target: { value: '2020-01-01T09:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    assert.match(screen.getByRole('alert').textContent ?? '', /future/);
    assert.equal(picked.length, 0);
    fireEvent.click(screen.getByRole('button', { name: 'Send later' }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve and send at...' }));
    assert.match(screen.getByRole('menu', { name: 'Approve and send at...' }).textContent ?? '', /in .+/);
  });

  it('passes a future preset to the caller', () => {
    const { fireEvent, render, screen } = testing;
    const picked: { value: Date | null } = { value: null };
    render(<SchedulePicker onPick={(at) => { picked.value = at; }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send later' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Tomorrow/ }));
    if (!picked.value) throw new Error('expected a future preset');
    assert.ok(picked.value.getTime() > Date.now());
  });
});
