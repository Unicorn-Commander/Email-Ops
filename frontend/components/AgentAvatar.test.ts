import assert from 'node:assert/strict';
import { it } from 'node:test';
import { agentAvatarSrc } from './AgentAvatar';

it('renders only HTTPS or app-relative avatar URLs', () => {
  assert.equal(agentAvatarSrc('perry', 'https://example.com/perry.png'), 'https://example.com/perry.png');
  assert.equal(agentAvatarSrc('perry', '/agent-avatars/perry.svg'), '/agent-avatars/perry.svg');
  for (const unsafe of ['javascript:alert(1)', 'data:image/svg+xml,bad', 'http://example.com/a', '//example.com/a']) {
    assert.equal(agentAvatarSrc('perry', unsafe), '/agent-avatars/perry.svg');
  }
});
