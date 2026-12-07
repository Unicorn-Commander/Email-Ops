import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import type { ScheduledSendView } from '@/lib/mailApi';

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
let ScheduledSendList: typeof import('./ScheduleViews').ScheduledSendList;
before(async () => {
  testing = await import('@testing-library/react');
  ScheduledSendList = (await import('./ScheduleViews')).ScheduledSendList;
});

afterEach(() => testing.cleanup());

describe('scheduled send list', () => {
  it('shows the queued message and reports cancellation', () => {
    const { fireEvent, render, screen } = testing;
    const row: ScheduledSendView = {
      id: 'scheduled-1',
      mailbox_id: 'mailbox-1',
      payload: { toAddress: 'recipient@example.com', subject: 'Fictional update', body: '' },
      send_at: '2026-11-15T09:00:00.000Z',
      state: 'PENDING',
      created_by: 'fictional-user',
      created_at: '2026-11-14T12:00:00.000Z',
      sent_at: null,
    };
    let cancelled: string | null = null;
    render(<ScheduledSendList items={[row]} onCancel={(item) => { cancelled = item.id; }} />);
    assert.match(screen.getByText('Fictional update').textContent ?? '', /Fictional update/);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    assert.equal(cancelled, 'scheduled-1');
  });

  it('EO-SILENT-F2b: a FAILED row is listed with a plain label and no Cancel button', () => {
    const { render, screen } = testing;
    const failed: ScheduledSendView = {
      id: 'scheduled-failed',
      mailbox_id: 'mailbox-1',
      payload: { toAddress: 'recipient@example.com', subject: 'Never went out', body: '' },
      send_at: '2026-11-15T09:00:00.000Z',
      state: 'failed',
      created_by: 'fictional-user',
      created_at: '2026-11-14T12:00:00.000Z',
      sent_at: null,
    };
    render(<ScheduledSendList items={[failed]} onCancel={() => assert.fail('must offer no action') } />);
    assert.ok(screen.getByText('Never went out'));
    assert.ok(screen.getByText('Failed, not sent'));
    assert.equal(screen.queryByRole('button', { name: 'Cancel' }), null);
  });

  it('EO-SILENT-F2: an unknown outcome says to check Sent and cannot be retried', () => {
    const { render, screen } = testing;
    const unknown: ScheduledSendView = {
      id: 'scheduled-unknown',
      mailbox_id: 'mailbox-1',
      payload: { toAddress: 'recipient@example.com', subject: 'Did it leave?', body: '' },
      send_at: '2026-11-15T09:00:00.000Z',
      state: 'failed',
      created_by: 'fictional-user',
      created_at: '2026-11-14T12:00:00.000Z',
      sent_at: null,
      failure_reason: 'send_outcome_unknown',
    };
    render(<ScheduledSendList items={[unknown]} onCancel={() => assert.fail('must offer no action')} />);
    assert.ok(screen.getByText('Outcome unknown, check Sent before retrying'));
    assert.equal(screen.queryByRole('button', { name: 'Cancel' }), null);
  });

  it('EO-STATE r2-2: a workspace-locked failure says the workspace is locked', () => {
    const { render, screen } = testing;
    const locked: ScheduledSendView = {
      id: 'scheduled-locked',
      mailbox_id: 'mailbox-1',
      payload: { toAddress: 'recipient@example.com', subject: 'Blocked by the lock', body: '' },
      send_at: '2026-11-15T09:00:00.000Z',
      state: 'failed',
      created_by: 'fictional-user',
      created_at: '2026-11-14T12:00:00.000Z',
      sent_at: null,
      failure_reason: 'workspace_inactive',
    };
    render(<ScheduledSendList items={[locked]} onCancel={() => assert.fail('must offer no action')} />);
    assert.ok(screen.getByText('Not sent: this workspace is locked'));
    assert.equal(screen.queryByText('Failed, not sent'), null);
  });
});
