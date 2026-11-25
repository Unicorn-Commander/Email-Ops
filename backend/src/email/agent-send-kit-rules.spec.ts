import {
  DEFAULT_PLACEHOLDER_RULES,
  agentSendKitBodyMatches,
  buildAgentSendKitDefinition,
  isSafePlaceholderRule,
} from './agent-send-kit';

const base = {
  bodyTemplate: 'Hi {x}',
  subjects: ['s'],
  recipients: ['a@example.com'],
  fromAddress: 'o@example.org',
  capPerDay: 1,
};

describe('EO-ABUSE-1a placeholder rule safety', () => {
  it.each([
    '(a+)+$',
    '(a|aa)*$',
    '(.*a){20}',
    'a+',
    'a*',
    '\\w{0,201}',
    '(?=a)a',
    '(a)\\1',
    'a{2,3}{2}',
    'a|b',
    '^a',
  ])('rejects %s at approve', (rule) => {
    expect(isSafePlaceholderRule(rule)).toBe(false);
    expect(() => buildAgentSendKitDefinition({ ...base, placeholderRules: { x: rule } })).toThrow(
      /placeholder_rules\.x/,
    );
  });

  it('accepts every default rule and typical safe rules', () => {
    for (const rule of Object.values(DEFAULT_PLACEHOLDER_RULES))
      expect(isSafePlaceholderRule(rule)).toBe(true);
    for (const rule of [
      '\\d{1,10}',
      '[A-Za-z0-9._-]{1,64}',
      'abc',
      '\\w{3}-\\d{2,4}',
      '[^\\s]{1,200}',
    ]) {
      expect(isSafePlaceholderRule(rule)).toBe(true);
    }
    expect(() => buildAgentSendKitDefinition(base)).not.toThrow();
  });

  it('rejects a rule over 200 chars', () => {
    expect(isSafePlaceholderRule('a'.repeat(201))).toBe(false);
  });

  it('a stored unsafe rule evaluates false fast', () => {
    const def = { ...buildAgentSendKitDefinition(base), placeholderRules: { x: '(a+)+$' } };
    const body = 'Hi ' + 'a'.repeat(10000) + '!';
    const t = Date.now();
    expect(agentSendKitBodyMatches(def, body)).toBe(false);
    expect(Date.now() - t).toBeLessThan(50);
  });

  it('a body over the cap is no-match', () => {
    const def = buildAgentSendKitDefinition(base);
    expect(agentSendKitBodyMatches(def, 'Hi ' + 'a'.repeat(100001))).toBe(false);
    expect(agentSendKitBodyMatches({ ...def, placeholderRules: { x: '\\w{1,5}' } }, 'Hi abc')).toBe(
      true,
    );
  });
});

describe('EO-ABUSE-1-F1 combined pattern is linear', () => {
  const def = (bodyTemplate: string, rules: Record<string, string>) =>
    buildAgentSendKitDefinition({ ...base, bodyTemplate, placeholderRules: rules });
  const time = (fn: () => boolean): [boolean, number] => {
    const t = Date.now();
    const r = fn();
    return [r, Date.now() - t];
  };

  it('adjacent accepted placeholders on a long non-matching body stay fast', () => {
    const d = def('{a}{b}{c}{d}!', {
      a: '\\w{1,200}',
      b: '\\w{1,200}',
      c: '[a-z]{0,200}',
      d: '.{1,200}',
    });
    const [r, ms] = time(() => agentSendKitBodyMatches(d, 'a'.repeat(10000) + '\u0000'));
    expect(r).toBe(false);
    expect(ms).toBeLessThan(50);
  });

  it('still matches correctly, including optional lines and astral chars', () => {
    const d = buildAgentSendKitDefinition({
      ...base,
      bodyTemplate: 'Hi {a}{b}\n\nopt {a}\n\nBye',
      optionalLines: [2],
      placeholderRules: { a: '\\d{1,3}', b: '[a-z]{2}-?' },
    });
    expect(agentSendKitBodyMatches(d, 'Hi 12ab-\n\nopt 7\n\nBye')).toBe(true);
    expect(agentSendKitBodyMatches(d, 'Hi 12ab-\n\nBye')).toBe(true);
    expect(agentSendKitBodyMatches(d, 'Hi 1234ab\n\nBye')).toBe(false);
    expect(agentSendKitBodyMatches(d, 'Hi 12ab\n\nBye\n')).toBe(false);
    const e = def('x{a}y', { a: '.{2}' });
    expect(agentSendKitBodyMatches(e, 'x\u{1F600}\u{1F600}y')).toBe(true);
  });

  it('rejects a template with too many placeholder uses', () => {
    expect(() => def('{a}'.repeat(65), { a: 'x' })).toThrow(/at most 64/);
  });
});
