import {
  agentSendKitBodyMatches,
  buildAgentSendKitDefinition,
  isSafePlaceholderRule,
  parsePlaceholderRule,
} from './agent-send-kit';

const base = {
  subjects: ['s'],
  recipients: ['a@example.com'],
  fromAddress: 'o@example.org',
  capPerDay: 1,
};

function matches(rule: string, body: string, template = 'Hi {x}!'): boolean {
  const def = buildAgentSendKitDefinition({
    ...base,
    bodyTemplate: template,
    placeholderRules: { x: rule },
  });
  return agentSendKitBodyMatches(def, body);
}

describe('EO-ABUSE-2 bounded literal alternation', () => {
  // The five live leadgen rule shapes, pasted exactly.
  it.each([
    ['(CalSavers|MyCTSavings|NY Secure Choice|OregonSaves)', 'NY Secure Choice', 'NY Secure'],
    ['(California|Connecticut|New York|Oregon)', 'New York', 'New Yor'],
    ['(1|5|10)', '10', '2'],
    ['(22,364|4,167|45,058|5,707)', '4,167', '4167'],
    [
      "(Austin, TX|Boston, MA|St. Louis, MO|Winston-Salem, NC|Coeur d'Alene, ID|AT&T Park, CA|Provo/Orem, UT)",
      'Provo/Orem, UT',
      'Provo',
    ],
  ])('rule %s parses, matches its literals, refuses a near-miss', (rule, ok, bad) => {
    expect(isSafePlaceholderRule(rule)).toBe(true);
    expect(matches(rule, `Hi ${ok}!`)).toBe(true);
    expect(matches(rule, `Hi ${bad}!`)).toBe(false);
    expect(matches(rule, `Hi ${ok}x!`)).toBe(false);
  });

  it('matches every alternative, with prefix and suffix', () => {
    const rule = 'v(1|5|10)b';
    for (const a of ['1', '5', '10']) expect(matches(rule, `Hi v${a}b!`)).toBe(true);
    expect(matches(rule, 'Hi v2b!')).toBe(false);
    expect(matches(rule, 'Hi v15b!')).toBe(false);
  });

  it('is combinable with a bounded atom outside the group', () => {
    expect(matches('\\d{1,3} (a|b)', 'Hi 12 b!')).toBe(true);
    expect(matches('\\d{1,3} (a|b)', 'Hi 12 c!')).toBe(false);
  });

  it('accepts 32 alternatives and refuses 33', () => {
    const alts = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join('|');
    expect(isSafePlaceholderRule(`(${alts(32)})`)).toBe(true);
    expect(isSafePlaceholderRule(`(${alts(33)})`)).toBe(false);
    expect(isSafePlaceholderRule('(a)')).toBe(false);
  });

  it('refuses an alternative over 64 chars and a rule over 1024', () => {
    expect(isSafePlaceholderRule(`(${'a'.repeat(64)}|b)`)).toBe(true);
    expect(isSafePlaceholderRule(`(${'a'.repeat(65)}|b)`)).toBe(false);
    expect(isSafePlaceholderRule(`(${Array(33).fill('a'.repeat(31)).join('|')})`)).toBe(false);
    expect(isSafePlaceholderRule(`x(${'a'.repeat(1030)}|b)`)).toBe(false);
  });

  it.each([
    '(a*|b)',
    '(a+|b)',
    '(a?|b)',
    '(a{2}|b)',
    '(a[b]|b)',
    '(a\\d|b)',
    '(a$|b)',
    '(^a|b)',
    '(a|)',
    '(|a)',
    '(a||b)',
    '((a|b)|c)',
    '(a|(b|c))',
    '(?:a|b)',
    '(?=a|b)',
    '(a|b)\\1',
    '(a|b)+',
    '(a|b)*',
    '(a|b)?',
    '(a|b){2}',
    '(a|b)(c|d)',
    'a|b',
    '(a|b',
    'a|b)',
    '(é|b)',
  ])('refuses %s', (rule) => {
    expect(parsePlaceholderRule(rule)).toBeNull();
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: 'Hi {x}',
        placeholderRules: { x: rule },
      }),
    ).toThrow(/placeholder_rules\.x/);
  });

  it('still refuses the EO-ABUSE-1 ReDoS corpus within its time budget', () => {
    const t = Date.now();
    for (const rule of [
      '(a+)+$',
      '(a|aa)*$',
      '(.*a){20}',
      '(a|a)*',
      '(a|aa)+',
      '(?=a)a',
      '(a)\\1',
    ]) {
      expect(isSafePlaceholderRule(rule)).toBe(false);
    }
    expect(Date.now() - t).toBeLessThan(50);
  });

  it('treats . inside an alternative as a literal dot, not a wildcard', () => {
    expect(matches('(a.b|c)', 'Hi a.b!')).toBe(true);
    expect(matches('(a.b|c)', 'Hi axb!')).toBe(false);
  });

  it('matches 32 long alternatives on a max body in linear time', () => {
    const alts = Array.from(
      { length: 32 },
      (_, i) => `${'a'.repeat(28)}${String(i).padStart(2, '0')}`,
    );
    const rule = `(${alts.join('|')})`;
    const def = buildAgentSendKitDefinition({
      ...base,
      bodyTemplate: '{x}',
      placeholderRules: { x: rule },
    });
    const time = (body: string) => {
      const t = process.hrtime.bigint();
      const r = agentSendKitBodyMatches(def, body);
      return [r, Number(process.hrtime.bigint() - t) / 1e6] as const;
    };
    const [okHit] = time(alts[31]);
    expect(okHit).toBe(true);
    const [r1, small] = time('a'.repeat(5000));
    const [r2, big] = time('a'.repeat(20000));
    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(big).toBeLessThan(500);
    expect(big).toBeLessThan(small * 30 + 50); // ~4x input, not quadratic
  });
});

describe('EO-ABUSE-2 F1/F3 long-rule allowance follows the parsed shape', () => {
  const build = (rule: string) =>
    buildAgentSendKitDefinition({
      ...base,
      bodyTemplate: 'Hi {x}!',
      placeholderRules: { x: rule },
    });

  it.each(['\\(' + 'a'.repeat(64), '[(]' + 'a'.repeat(64), 'a'.repeat(64) + '\\('])(
    'a non-group rule holding a paren (%#) over 64 chars is refused on new input',
    (rule) => {
      expect(() => build(rule)).toThrow(
        /at most 64 characters unless it holds one literal-alternation group/,
      );
    },
  );

  it('a stored non-group rule over 200 chars with an escaped paren no longer parses', () => {
    expect(parsePlaceholderRule('\\(' + 'a'.repeat(250))).toBeNull();
  });

  it('the group form over 64 chars is still accepted, and over 1024 names the 1024 allowance', () => {
    const alts = Array.from(
      { length: 32 },
      (_, i) => `Metro${String(i).padStart(2, '0')}${'x'.repeat(20)}`,
    );
    expect(() => build(`(${alts.join('|')})`)).not.toThrow();
    expect(() => build(`(${alts.join('|')}${'y'.repeat(100)})`)).toThrow(/1024/);
  });

  it('the refusal text names the alternation form', () => {
    expect(() => build('a+')).toThrow(/group of 2-32 plain literals/);
  });
});

describe('EO-ABUSE-2 F9 repeated literal+class group (thousands-separated number)', () => {
  const RULE = '[0-9]{1,3}(,[0-9]{3})*';
  const tpl = 'N={x}.';

  it.each(['1', '999', '1,000', '22,364', '4,167', '45,058', '1,234,567'])('matches %s', (v) => {
    expect(isSafePlaceholderRule(RULE)).toBe(true);
    expect(matches(RULE, `N=${v}.`, tpl)).toBe(true);
  });

  it.each(['1,00', '1000,000', ',123', '1,0000', '', '1,', '1,23,456', '1.000'])(
    'refuses %s',
    (v) => {
      expect(matches(RULE, `N=${v}.`, tpl)).toBe(false);
    },
  );

  it('caps the repeat: * is {0,8}, {0,3} stops at three groups', () => {
    const v8 = '1' + ',000'.repeat(8);
    expect(matches(RULE, `N=${v8}.`, tpl)).toBe(true);
    expect(matches(RULE, `N=${v8},000.`, tpl)).toBe(false);
    expect(matches('[0-9]{1,3}(,[0-9]{3}){0,3}', 'N=1,000,000,000.', tpl)).toBe(true);
    expect(matches('[0-9]{1,3}(,[0-9]{3}){0,3}', 'N=1,000,000,000,000.', tpl)).toBe(false);
  });

  it.each([
    '(a{1})*',
    '(,[0-9]{3}+)*',
    '(,[0-9,]{3})*', // literal inside the class
    '([0-9]{3})*', // no literal
    '(,[0-9]{3})+',
    '(,[0-9]{3}){0,9}', // k > 8
    '(,[0-9]{3}){1,3}',
    '(,[0-9]{3}){0,3}*',
    '((,[0-9]{3})*)*',
    '(,(a|b))*',
    '(,[0-9]*)*',
    '(,[0-9]{3}|x)*',
    '(,[0-9]{17})*',
    '(,\\d{3})*a(,\\d{3})*', // two groups
    '(,[^a]{3})*', // literal is a member of the negated class
    '(a\\w{3})*',
  ])('stays refused: %s', (rule) => {
    expect(isSafePlaceholderRule(rule)).toBe(false);
  });

  it('allows \\d and \\s classes and a literal outside them', () => {
    expect(isSafePlaceholderRule('(,\\d{3})*')).toBe(true);
    expect(isSafePlaceholderRule('(-\\d{2}){0,4}')).toBe(true);
  });

  it('is linear on a max-size adversarial body', () => {
    const def = buildAgentSendKitDefinition({
      ...base,
      bodyTemplate: '{x}',
      placeholderRules: { x: RULE },
    });
    const body = '1' + ',000'.repeat(4000) + ',00';
    const t = Date.now();
    expect(agentSendKitBodyMatches(def, body)).toBe(false);
    expect(Date.now() - t).toBeLessThan(200);
  });

  it('EO-ABUSE-3: pins the repeat-group atom cost (k*(n+1)=32 per use): 12 build, 13 refused', () => {
    // (,[0-9]{3})* is k=8 iterations x (n=3 class passes + 1 literal pass) = 32
    // atoms per use. The cost line (agent-send-kit.ts walkShape 'rep' branch)
    // MUST stay k*(n+1): if it became `+= 1`, 13 uses (416 real atoms) would
    // build under the 400 cap and this test fails.
    const build = (uses: number) =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: Array.from({ length: uses }, () => '{x}').join(' '),
        placeholderRules: { x: '(,[0-9]{3})*' },
      });
    expect(() => build(12)).not.toThrow();
    expect(() => build(13)).toThrow(/more than 400 placeholder rule atoms/);
  });

  it('F4 M11: twelve 32-alternative uses build; thirteen are refused (a group costs one atom per alternative)', () => {
    const alts = Array.from({ length: 32 }, (_, i) => `m${String(i).padStart(2, '0')}`);
    const rule = `(${alts.join('|')})`;
    const build = (uses: number) =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: Array.from({ length: uses }, () => '{x}').join(' '),
        placeholderRules: { x: rule },
      });
    expect(() => build(12)).not.toThrow();
    expect(() => build(13)).toThrow(/more than 400 placeholder rule atoms/);
  });

  it('F4 M10: a valid 1313-char alternation rule is refused (rule cap is 1024, not 4096)', () => {
    const rule = `(${Array.from({ length: 32 }, (_, i) => `${String(i).padStart(2, '0')}${'x'.repeat(38)}`).join('|')})`;
    expect(rule.length).toBe(1313);
    expect(isSafePlaceholderRule(rule)).toBe(false);
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: 'Hi {x}',
        placeholderRules: { x: rule },
      }),
    ).toThrow(/1024/);
  });
});
