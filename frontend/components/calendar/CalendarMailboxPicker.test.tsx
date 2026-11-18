import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import type { MailboxView } from '@/lib/mailboxApi';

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
let CalendarMailboxPicker: typeof import('./CalendarMailboxPicker').CalendarMailboxPicker;
before(async () => {
  testing = await import('@testing-library/react');
  CalendarMailboxPicker = (await import('./CalendarMailboxPicker')).CalendarMailboxPicker;
});

afterEach(() => testing.cleanup());

const mailboxes = [
  { id: 'shared-mailbox', email_address: 'shared@example.com', owner_kind: 'SHARED' },
  { id: 'owner-mailbox', email_address: 'owner@example.com', owner_kind: 'HUMAN' },
] as MailboxView[];

describe('calendar mailbox picker', () => {
  it('switches the view mailbox and preserves it when the parent retries', () => {
    const { fireEvent, render, screen } = testing;
    let selected = 'owner-mailbox';
    const renderPicker = () => render(
      <CalendarMailboxPicker
        mailboxes={mailboxes}
        value={selected}
        onChange={(mailboxId) => { selected = mailboxId; }}
      />,
    );
    renderPicker();
    fireEvent.change(screen.getByRole('combobox', { name: 'Mailbox' }), { target: { value: 'shared-mailbox' } });
    assert.equal(selected, 'shared-mailbox');
    testing.cleanup();
    renderPicker();
    assert.equal((screen.getByRole('combobox', { name: 'Mailbox' }) as HTMLSelectElement).value, 'shared-mailbox');
  });
});
