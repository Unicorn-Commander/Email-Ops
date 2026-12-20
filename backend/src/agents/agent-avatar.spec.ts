import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_AVATARS_PATH,
  AVATAR_ALLOWED_HOST_SUFFIXES,
  DEFAULT_PUBLIC_BASE_URL,
  PLACEHOLDER_AVATAR_KEYS,
  agentAvatarAbsoluteUrl,
  agentAvatarPath,
  isSafeAvatarUrl,
  publicBaseUrl,
} from './agent-avatar';

/**
 * The ONE avatar resolution rule (mirrored by frontend/components/AgentAvatar):
 * avatarUrl → shipped per-key placeholder → default.svg — plus the absolute-URL
 * form outbound mail embeds (EMAIL_OPS_PUBLIC_BASE_URL, default the canonical
 * public origin).
 */
describe('agent-avatar resolution', () => {
  it('an explicit SAFE avatarUrl always wins (even for a known placeholder key)', () => {
    expect(agentAvatarPath({ key: 'perry', avatarUrl: 'https://cdn.magicunicorn.tech/perry.png' })).toBe(
      'https://cdn.magicunicorn.tech/perry.png',
    );
    expect(agentAvatarPath({ key: 'unknown', avatarUrl: '/agent-avatars/custom.svg' })).toBe(
      '/agent-avatars/custom.svg',
    );
  });

  it('F89c: isSafeAvatarUrl accepts same-origin paths and https on our domains', () => {
    expect([...AVATAR_ALLOWED_HOST_SUFFIXES].sort()).toEqual([
      'magicunicorn.dev',
      'magicunicorn.tech',
      'unicorncommander.ai',
    ]);
    for (const ok of [
      '/avatars/x.png',
      '/agent-avatars/custom.svg',
      'https://cdn.magicunicorn.tech/a.png',
      'https://email-ops.unicorncommander.ai/a.png',
      'https://magicunicorn.tech/a.png',
      // EO-AVATAR-DEV-HOST-1: the dogfood origin, same exact-host/subdomain rule.
      'https://magicunicorn.dev/a.png',
      'https://cdn.example.com/a.png',
    ]) {
      expect(isSafeAvatarUrl(ok)).toBe(true);
    }
  });

  it('F89c: isSafeAvatarUrl refuses other schemes, protocol-relative and foreign https', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:image/svg+xml,bad',
      'vbscript:msgbox(1)',
      'http://cdn.magicunicorn.tech/a.png',
      '//evil.example/a.png',
      'https://evil.example/a.png',
      'https://not-magicunicorn.tech/a.png',
      'https://evil.unicorncommander.ai.evil.example/a.png',
      'https://user:pass@cdn.magicunicorn.tech/a.png',
      // EO-AVATAR-DEV-HOST-1: https-only and no look-alike suffix, dev origin too.
      'http://magicunicorn.dev/a.png',
      'http://cdn.example.com/a.png',
      'https://magicunicorn.dev.evil.example/a.png',
      'https://not-magicunicorn.dev/a.png',
      'https://user:pass@magicunicorn.dev/a.png',
      'relative.png',
      ' /avatars/x.png',
      '/\\evil.example/a.png',
      '/\t/avatars/x.png',
    ]) {
      expect(isSafeAvatarUrl(bad)).toBe(false);
    }
  });

  it('F89c: an UNSAFE stored avatarUrl is ignored (falls back to placeholder/default)', () => {
    expect(agentAvatarPath({ key: 'perry', avatarUrl: 'javascript:alert(1)' })).toBe(
      `${AGENT_AVATARS_PATH}/perry.svg`,
    );
    expect(agentAvatarPath({ key: 'unknown', avatarUrl: 'https://evil.example/a.png' })).toBe(
      `${AGENT_AVATARS_PATH}/default.svg`,
    );
    expect(agentAvatarPath({ key: 'unknown', avatarUrl: '//evil.example/a.png' })).toBe(
      `${AGENT_AVATARS_PATH}/default.svg`,
    );
  });

  it('EO-AVATAR-DOOR-TESTS-1: resolver accepts a magicunicorn.dev avatarUrl and ignores the look-alike host', () => {
    // EO-AVATAR-DEV-HOST-1 at the RESOLVER level (unit spec above only covers
    // isSafeAvatarUrl): a stored subdomain URL of the dogfood origin resolves.
    expect(agentAvatarPath({ key: 'perry', avatarUrl: 'https://cdn.example.com/x.png' })).toBe(
      'https://cdn.example.com/x.png',
    );
    // A look-alike host is unsafe, so it is ignored: per-key placeholder for a
    // known key, default.svg for an unknown one.
    expect(
      agentAvatarPath({ key: 'perry', avatarUrl: 'https://magicunicorn.dev.evil.com/x.png' }),
    ).toBe(`${AGENT_AVATARS_PATH}/perry.svg`);
    expect(
      agentAvatarPath({ key: 'unknown', avatarUrl: 'https://magicunicorn.dev.evil.com/x.png' }),
    ).toBe(`${AGENT_AVATARS_PATH}/default.svg`);
  });

  it('a known key resolves its shipped placeholder (case/whitespace tolerant)', () => {
    for (const key of PLACEHOLDER_AVATAR_KEYS) {
      expect(agentAvatarPath({ key })).toBe(`${AGENT_AVATARS_PATH}/${key}.svg`);
    }
    expect(agentAvatarPath({ key: ' Perry ' })).toBe(`${AGENT_AVATARS_PATH}/perry.svg`);
  });

  it('an unknown/blank key falls back to default.svg', () => {
    expect(agentAvatarPath({ key: 'brand-new-agent' })).toBe(`${AGENT_AVATARS_PATH}/default.svg`);
    expect(agentAvatarPath({ key: null })).toBe(`${AGENT_AVATARS_PATH}/default.svg`);
    expect(agentAvatarPath({})).toBe(`${AGENT_AVATARS_PATH}/default.svg`);
    // A blank avatarUrl is "unset", not an avatar.
    expect(agentAvatarPath({ key: '', avatarUrl: '  ' })).toBe(
      `${AGENT_AVATARS_PATH}/default.svg`,
    );
  });

  // EO-AVATAR-FE-HOSTS-1: the frontend resolver must use this exact host list
  // ("one rule, both sides"). CI checks out the whole repo, so the spec can
  // read the frontend source; if the lists drift, this fails loudly.
  it('EO-AVATAR-FE-HOSTS-1: frontend/components/AgentAvatar.tsx carries the same host suffixes', () => {
    const fePath = join(
      __dirname,
      '..',
      '..',
      '..',
      'frontend',
      'components',
      'AgentAvatar.tsx',
    );
    const source = readFileSync(fePath, 'utf8');
    for (const suffix of AVATAR_ALLOWED_HOST_SUFFIXES) {
      expect(source).toContain(`'${suffix}'`);
    }
  });

  it('publicBaseUrl defaults to the canonical origin and strips trailing slashes', () => {
    expect(publicBaseUrl(() => undefined)).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(publicBaseUrl(() => '')).toBe(DEFAULT_PUBLIC_BASE_URL);
    expect(publicBaseUrl(() => 'https://mail.example.test/')).toBe('https://mail.example.test');
  });

  it('agentAvatarAbsoluteUrl roots relative paths on the base and passes absolutes through', () => {
    const env = (k: string) =>
      k === 'EMAIL_OPS_PUBLIC_BASE_URL' ? 'https://mail.example.test/' : undefined;
    expect(agentAvatarAbsoluteUrl({ key: 'perry' }, env)).toBe(
      'https://mail.example.test/agent-avatars/perry.svg',
    );
    expect(agentAvatarAbsoluteUrl({ key: 'nobody' }, env)).toBe(
      'https://mail.example.test/agent-avatars/default.svg',
    );
    expect(agentAvatarAbsoluteUrl({ key: 'x', avatarUrl: '/agent-avatars/custom.svg' }, env)).toBe(
      'https://mail.example.test/agent-avatars/custom.svg',
    );
    expect(
      agentAvatarAbsoluteUrl({ key: 'x', avatarUrl: 'https://cdn.unicorncommander.ai/a.png' }, env),
    ).toBe('https://cdn.unicorncommander.ai/a.png');
    // Default base when env is unset.
    expect(agentAvatarAbsoluteUrl({ key: 'prudence' }, () => undefined)).toBe(
      `${DEFAULT_PUBLIC_BASE_URL}/agent-avatars/prudence.svg`,
    );
  });
});
