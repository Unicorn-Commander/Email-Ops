import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { agentRailStatusRows } from './agentRailStatus';

describe('agentRailStatusRows (EO-FIRST-RUN-BATCH-1 E4)', () => {
  it('uses plain words for a connected provider', () => {
    const rows = agentRailStatusRows({ linked: true, providerLabel: 'Gmail', paused: false });
    assert.equal(rows[0].title, 'Gmail connected');
    assert.match(rows[0].body, /signed in/);
    assert.equal(rows[1].title, 'Read-only access on');
  });

  it('uses plain words for an unconnected provider', () => {
    const rows = agentRailStatusRows({ linked: false, providerLabel: 'Microsoft 365', paused: false });
    assert.equal(rows[0].title, 'Microsoft 365 not connected');
    assert.match(rows[0].body, /Sign in/);
  });

  it('keeps the paused state distinct', () => {
    const paused = agentRailStatusRows({ linked: true, providerLabel: 'Gmail', paused: true });
    const running = agentRailStatusRows({ linked: true, providerLabel: 'Gmail', paused: false });
    assert.equal(paused[2].title, 'Agents paused globally');
    assert.equal(running[2].title, 'Agent watches, does not act');
  });

  it('contains no internal rail jargon', () => {
    const text = JSON.stringify(
      [
        agentRailStatusRows({ linked: true, providerLabel: 'Gmail', paused: false }),
        agentRailStatusRows({ linked: false, providerLabel: 'Microsoft 365', paused: true }),
      ],
    );
    for (const jargon of ['Broker token', 'Read fence', 'observe mode', 'stats/analyze']) {
      assert.equal(text.includes(jargon), false, `rail must not contain "${jargon}"`);
    }
  });
});
