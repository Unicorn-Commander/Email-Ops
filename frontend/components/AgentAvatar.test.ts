import assert from 'node:assert/strict';
import { it } from 'node:test';
import { agentAvatarSrc } from './AgentAvatar';

it('renders only app-relative paths or HTTPS on our own domains', () => {
  assert.equal(agentAvatarSrc('perry', '/agent-avatars/perry.svg'), '/agent-avatars/perry.svg');
  for (const ok of [
    'https://magicunicorn.dev/a.png',
    'https://cdn.magicunicorn.tech/a.png',
    'https://email-ops.unicorncommander.ai/a.png',
  ]) {
    assert.equal(agentAvatarSrc('perry', ok), ok);
  }
  for (const unsafe of [
    'javascript:alert(1)',
    'data:image/svg+xml,bad',
    'http://example.com/a',
    '//example.com/a',
    // EO-AVATAR-FE-HOSTS-1: any foreign https host now falls back too.
    'https://example.com/perry.png',
    // No dot boundary: evilmagicunicorn.dev is not a subdomain of magicunicorn.dev.
    'https://evilmagicunicorn.dev/a.png',
    'https://magicunicorn.dev.evil.com/a.png',
    'https://user:pw@magicunicorn.dev/a.png',
  ]) {
    assert.equal(agentAvatarSrc('perry', unsafe), '/agent-avatars/perry.svg');
  }
});
