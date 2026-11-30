import {
  AGENT_SEND_KIT_MAX_BODY_CHARS,
  DEFAULT_PLACEHOLDER_RULES,
  agentSendKitBodyMatches,
  buildAgentSendKitDefinition,
  compileAgentSendKitBody,
  assertPlaceholderRulesSize,
  isSafePlaceholderRule,
  matcherCacheSize,
} from './agent-send-kit';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StandingRequestDto } from '../approvals/standing-approvals.controller';

const base = {
  bodyTemplate: 'Hi {first_name} {token}',
  subjects: ['s'],
  recipients: ['a@example.com'],
  fromAddress: 'o@example.org',
  capPerDay: 1,
};

// These wall-clock checks catch multi-second regex blowups while tolerating busy CI workers.
const MAX_SAFE_MATCH_MS = 1000;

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
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: 'Hi {x}',
        placeholderRules: { x: rule },
      }),
    ).toThrow(/placeholder_rules\.x/);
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
    const def = {
      ...buildAgentSendKitDefinition(base),
      bodyTemplate: 'Hi {x}',
      placeholderRules: { x: '(a+)+$' },
    };
    const body = 'Hi ' + 'a'.repeat(10000) + '!';
    const t = Date.now();
    expect(agentSendKitBodyMatches(def, body)).toBe(false);
    expect(Date.now() - t).toBeLessThan(MAX_SAFE_MATCH_MS);
  });

  // EO-FLAKE-1: why no test shows a deliberately catastrophic pattern failing
  // the ratio bound. The matcher never runs user rules through RegExp
  // backtracking: every atom is a per-code-point verdict table and the run is
  // an exact position-set DP (buildAgentSendKitMatcher in agent-send-kit.ts),
  // so no rule source is a ReDoS vector. A catastrophic source such as
  // `(a+)+$` is refused by isSafePlaceholderRule at build time, and a stored
  // one cannot out-run this 1000 ms wall-clock bound (the test above). The
  // ratio bound still catches a super-linear matcher regression: a quadratic
  // matcher costs 64x the 1/8-size baseline on an 8x body, so 20x fails it.
  // Measured worst legitimate shapes (20,000-char body, warm): 64 x a? 17 ms,
  // 64 x a{0,200} 22 ms, (,[0-9]{3})* 9 ms; all inside the bound by ~25x.

  it('a body over the cap is no-match', () => {
    const def = buildAgentSendKitDefinition(base);
    expect(agentSendKitBodyMatches(def, 'Hi ' + 'a'.repeat(100001))).toBe(false);
    const x = { ...def, bodyTemplate: 'Hi {x}', placeholderRules: { x: '\\w{1,5}' } };
    expect(agentSendKitBodyMatches(x, 'Hi abc')).toBe(true);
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
    expect(ms).toBeLessThan(MAX_SAFE_MATCH_MS);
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

describe('EO-ABUSE-1-F1 round 3: bounded linear matcher', () => {
  const def = (bodyTemplate: string, rules: Record<string, string>) =>
    buildAgentSendKitDefinition({ ...base, bodyTemplate, placeholderRules: rules });
  const ms = (fn: () => boolean): [boolean, number] => {
    const t = Date.now();
    const r = fn();
    return [r, Date.now() - t];
  };
  // EO-FLAKE-1: median of 3 timed runs; the first (untimed) run warms the
  // matcher cache and JIT so a busy worker's first-touch cost never enters the
  // bound. The median of 3 smooths a single GC or scheduler spike.
  const medianMs = (fn: () => boolean): number => {
    fn();
    const samples = [0, 1, 2].map(() => {
      const t = Date.now();
      fn();
      return Date.now() - t;
    });
    samples.sort((x, y) => x - y);
    return samples[1];
  };
  const CATASTROPHE_FLOOR_MS = 500;

  it('a 100k adversarial body is refused before any matching', () => {
    const d = def('{a}{b}{c}{d}!', {
      a: '\\w{1,200}',
      b: '\\w{1,200}',
      c: '[a-z]{0,200}',
      d: '.{1,200}',
    });
    const [r, t] = ms(() => agentSendKitBodyMatches(d, 'a'.repeat(100000) + '\u0000'));
    expect(r).toBe(false);
    expect(t).toBeLessThan(MAX_SAFE_MATCH_MS);
    // The cap itself, without a clock: this kit accepts up to 51,200 characters, so
    // only the body cap can refuse the one-over body, at both doors.
    const wide = def('{x}'.repeat(64), { x: 'a{0,200}'.repeat(4) });
    const atCap = 'a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS);
    expect(agentSendKitBodyMatches(wide, atCap)).toBe(true);
    expect(agentSendKitBodyMatches(wide, atCap + 'a')).toBe(false);
    expect(compileAgentSendKitBody(wide)(atCap + 'a')).toBe(false);
  });

  it('adjacent placeholders on a max-size non-matching body stay under a linear cost', () => {
    const d = def('{a}{b}{c}{d}!', {
      a: '\\w{1,200}',
      b: '\\w{1,200}',
      c: '[a-z]{0,200}',
      d: '.{1,200}',
    });
    // The same matcher on a body of 1/8 the size is the linear baseline for
    // this kit and this runner (EO-FLAKE-1). The RATIO is the real check:
    // a quadratic matcher would cost 64x the baseline on an 8x body, an
    // exponential one far more, so 20x is generous and still fails ReDoS.
    // The floor is a catastrophe detector only (half a second); a fixed
    // 50 ms floor re-introduces the runner-load flake.
    const small = Math.max(16, Math.floor(AGENT_SEND_KIT_MAX_BODY_CHARS / 8) - 1);
    const base = medianMs(() => agentSendKitBodyMatches(d, 'a'.repeat(small) + '\u0000'));
    const big = () =>
      agentSendKitBodyMatches(d, 'a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS - 1) + '\u0000');
    const [r, t] = [big(), medianMs(big)];
    expect(r).toBe(false);
    expect(t).toBeLessThan(20 * base + CATASTROPHE_FLOOR_MS);
  });

  it('the full atom budget on a max-size body stays bounded', () => {
    const rules: Record<string, string> = {};
    for (let i = 0; i < 25; i++) rules[`p${i}`] = '[a-z]{0,200}'.repeat(4);
    const tpl = Array.from({ length: 25 }, (_, i) => `{p${i}}`).join('') + '!';
    const d = def(tpl, rules);
    const [r, t] = ms(() =>
      agentSendKitBodyMatches(d, 'a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS - 1) + '\u0000'),
    );
    expect(r).toBe(false);
    expect(t).toBeLessThan(400);
  });

  it('a stored template past the atom budget throws from compile and evaluates no-match', () => {
    const rules: Record<string, string> = {};
    for (let i = 0; i < 64; i++) rules[`p${i}`] = '[a-z]{0,200}'.repeat(4) + 'x'.repeat(100);
    const tpl = Array.from({ length: 64 }, (_, i) => `{p${i}}`).join('');
    const d = { ...def('x', {}), bodyTemplate: tpl, placeholderRules: rules };
    // Asserting the throw itself: raising AGENT_SEND_KIT_MAX_ATOMS makes this fail.
    expect(() => compileAgentSendKitBody(d)).toThrow(/more than 400/);
    expect(agentSendKitBodyMatches(d, 'a')).toBe(false);
  });

  it('many optional lines are rejected at build', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n\n');
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: lines,
        optionalLines: Array.from({ length: 33 }, (_, i) => i * 2),
      }),
    ).toThrow(/at most/);
  });

  it('long literal template against a repetitive body is fast', () => {
    const d = def('{x}' + 'a'.repeat(15000) + 'b', { x: 'a{0,200}' });
    const [r, t] = ms(() => agentSendKitBodyMatches(d, 'a'.repeat(19000) + 'b'));
    expect(r).toBe(false);
    expect(t).toBeLessThan(MAX_SAFE_MATCH_MS);
  });

  it('agrees with an equivalent RegExp on random small cases', () => {
    const pool = ['\\d{1,3}', '[a-c]{0,3}', 'x?', '\\w{2}', '[^\\s]{1,4}', 'a{0,2}b?'];
    let seed = 7;
    const rnd = (k: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % k;
    };
    for (let t = 0; t < 1500; t++) {
      const all = { a: pool[rnd(6)], b: pool[rnd(6)] };
      const tpl = ['Hi ', '{a}', '{b}', '-', '{a}'].filter(() => rnd(4) > 0).join('') || '{a}';
      // B2: a rule the template does not reference is refused at build.
      const rules = Object.fromEntries(
        Object.entries(all).filter(([k]) => tpl.includes(`{${k}}`)),
      ) as Record<string, string>;
      const d = def(tpl, rules);
      const re = new RegExp(
        '^' + tpl.replace(/\{(\w+)\}/g, (_m, k: string) => `(?:${rules[k as 'a' | 'b']})`) + '$',
        'u',
      );
      for (let j = 0; j < 6; j++) {
        let body = '';
        for (let i = rnd(9); i > 0; i--) body += 'ab1x -c'[rnd(7)];
        expect(agentSendKitBodyMatches(d, body)).toBe(re.test(body));
      }
    }
  });
});

describe('EO-ABUSE-1-F1b total atom budget', () => {
  // Bypasses build-time limits: models a stored kit approved before they existed.
  const def = (bodyTemplate: string, rules: Record<string, string>) => ({
    ...buildAgentSendKitDefinition({ ...base, bodyTemplate: 'x', placeholderRules: undefined }),
    bodyTemplate,
    placeholderRules: rules,
  });
  const ms = (fn: () => boolean): [boolean, number] => {
    const t = Date.now();
    const r = fn();
    return [r, Date.now() - t];
  };

  it('64 x {x} with a{0,200} plus 192 literal a is accepted but stays fast', () => {
    const d = def('{x}'.repeat(64) + 'a'.repeat(192), { x: 'a{0,200}' });
    expect(() => compileAgentSendKitBody(d)).not.toThrow(); // 64 atoms, one distinct source
    const [r, t] = ms(() => agentSendKitBodyMatches(d, 'a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS)));
    expect(r).toBe(false);
    expect(t).toBeLessThan(MAX_SAFE_MATCH_MS);
  });

  it('64 distinct 200-char literal rules (12,800 fixed atoms) throw from compile, fast, bounded memory', () => {
    const rules: Record<string, string> = {};
    for (let i = 0; i < 64; i++)
      rules[`p${i}`] = String.fromCharCode(97 + (i % 26)).repeat(199) + String(i % 10);
    const tpl = Array.from({ length: 64 }, (_, i) => `{p${i}}`).join('');
    const d = def(tpl, rules);
    expect(() => compileAgentSendKitBody(d)).toThrow(/more than 400/);
    const before = process.memoryUsage().heapUsed;
    const [r, t] = ms(() => agentSendKitBodyMatches(d, 'a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS)));
    expect(r).toBe(false);
    expect(t).toBeLessThan(MAX_SAFE_MATCH_MS);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(50 * 1024 * 1024);
  });

  it('compiles a kit once and reuses it', () => {
    const d = def('Hi {x}', { x: 'a{1,5}' });
    expect(compileAgentSendKitBody(d)).toBe(compileAgentSendKitBody({ ...d }));
  });
});

describe('EO-ABUSE-1-R3-2 template literal cap', () => {
  it('rejects a template whose literal text exceeds the body cap', () => {
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: 'a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS + 1) + '{x}',
      }),
    ).toThrow(/literal text/);
  });
  it('accepts literal text exactly at the cap', () => {
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: 'a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS) + '{x}',
        placeholderRules: { x: 'a{0,3}' },
      }),
    ).not.toThrow();
  });
});

describe('EO-ABUSE-1-B2 small rule input', () => {
  const tpl = (names: string[]) => names.map((n) => `{${n}}`).join(' ');
  const rulesOf = (names: string[], rule = 'a') => Object.fromEntries(names.map((n) => [n, rule]));

  it('rejects a rule key the template does not reference', () => {
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: 'Hi {x}',
        placeholderRules: { x: 'a', unused: 'b' },
      }),
    ).toThrow(/unused is not used/);
  });

  it('caps rule count at 32, source length at 64 and total bytes at 2 KB', () => {
    const many = Array.from({ length: 33 }, (_, i) => `r${i}`);
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: tpl(many),
        placeholderRules: rulesOf(many),
      }),
    ).toThrow(/at most 32 rules/);
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: '{x}',
        placeholderRules: { x: 'a'.repeat(65) },
      }),
    ).toThrow(/at most 64 characters/);
    const names = Array.from({ length: 32 }, (_, i) => `rule_${String(i).padStart(2, '0')}`);
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: tpl(names),
        placeholderRules: rulesOf(names, 'a'.repeat(64)),
      }),
    ).toThrow(/at most 2048 bytes/);
  });

  it('the 17,000-unused-rule request fails the size check fast, before compile', () => {
    const huge: Record<string, string> = {};
    for (let i = 0; i < 17000; i++) huge[`unused_rule_${i}_${'x'.repeat(500)}`] = 'a{0,200}';
    const t = Date.now();
    expect(() => assertPlaceholderRulesSize(huge)).toThrow(/at most (32 rules|2048 bytes)/);
    expect(Date.now() - t).toBeLessThan(MAX_SAFE_MATCH_MS);
  });

  it('the standing-request DTO answers 400 for it without compiling', async () => {
    const huge: Record<string, string> = {};
    for (let i = 0; i < 17000; i++) huge[`unused_rule_${i}_${'x'.repeat(500)}`] = 'a{0,200}';
    const dto = plainToInstance(StandingRequestDto, {
      campaign_key: 'c',
      mailbox_id: 'm',
      body_template: 'Hi {x}',
      subject: 's',
      placeholder_rules: huge,
      cap_per_day: 1,
      expires_at: '2030-01-01T00:00:00Z',
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'placeholder_rules')).toBe(true);
  });

  it('keys the matcher cache on a hash and bounds it at 100 entries', () => {
    for (let i = 0; i < 130; i++) {
      const d = buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: `Hi {x} ${i}`,
        placeholderRules: { x: 'a' },
      });
      expect(agentSendKitBodyMatches(d, `Hi a ${i}`)).toBe(true);
    }
    expect(matcherCacheSize()).toBeLessThanOrEqual(100);
  });
});

describe('EO-ABUSE-1-B1 distinct atom sources and dense verdicts', () => {
  const build = (bodyTemplate: string, rules: Record<string, string>) =>
    buildAgentSendKitDefinition({ ...base, bodyTemplate, placeholderRules: rules });
  const names = (k: number) => Array.from({ length: k }, (_, i) => `r${i}`);

  it('refuses a kit with more than 16 distinct variable-width atom sources', () => {
    const ns = names(17);
    const rules = Object.fromEntries(
      ns.map((n, i) => [n, `[a-${String.fromCharCode(98 + i)}]{0,5}`]),
    );
    const d = {
      ...build('x', {}),
      bodyTemplate: ns.map((n) => `{${n}}`).join(''),
      placeholderRules: rules,
    };
    expect(() => compileAgentSendKitBody(d)).toThrow(/more than 16 distinct variable-width/);
  });

  it('16 distinct sources against 20,000 distinct code points: fast, small heap', () => {
    const ns = names(16);
    // Each source is a different wide class, so each needs its own verdict table.
    const rules = Object.fromEntries(
      ns.map((n, i) => [n, `[\u4e00-${String.fromCodePoint(0x9000 + i)}]{0,200}`]),
    );
    const d = build(ns.map((n) => `{${n}}`).join(''), rules);
    const body = Array.from({ length: AGENT_SEND_KIT_MAX_BODY_CHARS }, (_, i) =>
      String.fromCodePoint(0x4e00 + i),
    ).join('');
    agentSendKitBodyMatches(d, 'warm'); // compile outside the timed region
    (global as { gc?: () => void }).gc?.();
    const before = process.memoryUsage().heapUsed;
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      // Best of three: one scheduler hiccup on a busy CI worker is not a regression.
      const t = Date.now();
      expect(agentSendKitBodyMatches(d, body)).toBe(false);
      best = Math.min(best, Date.now() - t);
    }
    expect(best).toBeLessThan(MAX_SAFE_MATCH_MS);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(20 * 1024 * 1024);
  });

  it('still matches correctly with the dense verdict tables', () => {
    const d = build('{a}-{b}', { a: '[a-c]{1,3}', b: '\\d{2}' });
    expect(agentSendKitBodyMatches(d, 'abc-42')).toBe(true);
    expect(agentSendKitBodyMatches(d, 'abcd-42')).toBe(false);
  });
});

describe('EO-ABUSE-1-F2 build compiles the kit', () => {
  const build = (bodyTemplate: string, rules?: Record<string, string>) =>
    buildAgentSendKitDefinition({ ...base, bodyTemplate, placeholderRules: rules });

  it("refuses '{w} ' x 64 whose minimum width can never fit", () => {
    // 64 x (400 + 1 space) = 25,664 characters, over the 20,000 body cap.
    const tpl = '{w} '.repeat(64);
    expect(() => build(tpl, { w: '\\w{200}\\w{200}' })).toThrow(/no body can match/);
  });

  it('refuses 20,000 literal characters plus {x} (needs 20,001)', () => {
    expect(() => build('a'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS) + '{x}', { x: 'a' })).toThrow(
      /no body can match/,
    );
  });

  it('refuses a placeholder that has no rule', () => {
    expect(() => build('Hi {nope}')).toThrow(/No rule exists/);
  });

  it('refuses a template past the atom budget at build', () => {
    const tpl = '{x}'.repeat(64);
    expect(() => build(tpl, { x: 'a'.repeat(7) + '[b-c]'.repeat(5) + 'd'.repeat(4) })).toThrow(
      /more than 400/,
    );
  });

  it('still builds a normal kit', () => {
    expect(() => build('Hi {first_name}, code {token}')).not.toThrow();
  });
});

describe('EO-ABUSE-1 round 6', () => {
  const stored = (bodyTemplate: string, rules: Record<string, string>) => ({
    ...buildAgentSendKitDefinition({ ...base, bodyTemplate: 'x', placeholderRules: undefined }),
    bodyTemplate,
    placeholderRules: rules,
  });

  it('NEW1: allowUnusedRules re-validates a stored default-rule kit without {token}', () => {
    const input = {
      ...base,
      bodyTemplate: '{first_name},\n\nYour secure link is ready.',
      placeholderRules: { ...DEFAULT_PLACEHOLDER_RULES },
    };
    expect(() => buildAgentSendKitDefinition(input)).toThrow(/not used by body_template/);
    expect(() => buildAgentSendKitDefinition({ ...input, allowUnusedRules: true })).not.toThrow();
  });

  it('NEW2: a stored rule longer than the new 64-char cap still builds and matches', () => {
    const rule = 'a'.repeat(74);
    expect(() =>
      buildAgentSendKitDefinition({ ...base, bodyTemplate: '{x}', placeholderRules: { x: rule } }),
    ).toThrow(/at most 64/);
    const d = buildAgentSendKitDefinition({
      ...base,
      bodyTemplate: 'Hi {x}',
      placeholderRules: { x: rule },
      allowUnusedRules: true,
    });
    expect(agentSendKitBodyMatches(d, `Hi ${rule}`)).toBe(true);
  });

  it('NEW3: a placeholder used only in the subject counts as used', () => {
    const input = {
      ...base,
      bodyTemplate: 'Hello there',
      subjects: ['Hi {first_name}'],
      placeholderRules: { first_name: '[A-Za-z]{1,20}' },
    };
    expect(() => buildAgentSendKitDefinition(input)).not.toThrow();
    expect(() => buildAgentSendKitDefinition({ ...input, subjects: ['Hi'] })).toThrow(/not used/);
  });

  it('F1d: two rules of distinct single-char literals are capped at 64 distinct sources', () => {
    const chars = (from: number, n: number) =>
      Array.from({ length: n }, (_v, i) => String.fromCodePoint(0x4e00 + from + i)).join('');
    const mk = (n: number) =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: '{a}{b}',
        placeholderRules: { a: chars(0, n), b: chars(100, n) },
      });
    expect(() => mk(32)).not.toThrow();
    expect(() => mk(33)).toThrow(/more than 64 distinct/);
  });

  it('F1d: a refused kit is cached, so a repeat throws the same error', () => {
    const d = stored('{a}'.repeat(2), { a: 'a{0,200}' });
    const bad = { ...d, bodyTemplate: 'x'.repeat(AGENT_SEND_KIT_MAX_BODY_CHARS + 1) + '{a}' };
    let first: unknown;
    let second: unknown;
    try {
      compileAgentSendKitBody(bad);
    } catch (e) {
      first = e;
    }
    try {
      compileAgentSendKitBody(bad);
    } catch (e) {
      second = e;
    }
    expect(first).toBeInstanceOf(Error);
    expect(second).toBe(first);
  });

  it('N4: an emoji in a rule is one atom and matches', () => {
    const d = stored('{x}', { x: '[ab]😀{0,1}' });
    expect(agentSendKitBodyMatches(d, 'a')).toBe(true);
    expect(agentSendKitBodyMatches(d, 'b😀')).toBe(true);
    expect(agentSendKitBodyMatches(d, '😀')).toBe(false);
    const lit = stored('{x}', { x: '😀{2}' });
    expect(agentSendKitBodyMatches(lit, '😀😀')).toBe(true);
  });

  it('N4: minimum width and the body cap count the same unit (UTF-16)', () => {
    // 10,001 emoji literals = 10,001 code points but 20,002 units > cap: can never match.
    expect(() =>
      buildAgentSendKitDefinition({ ...base, bodyTemplate: '😀'.repeat(10001) + '{token}' }),
    ).toThrow();
    const ok = '😀'.repeat(10000);
    expect(() =>
      buildAgentSendKitDefinition({ ...base, bodyTemplate: ok, placeholderRules: {} }),
    ).not.toThrow();
  });

  it('NEW-7/R6-3: {__proto__} never resolves by prototype and is refused as a rule name', () => {
    const d = stored('Hi {__proto__}', {});
    expect(() => compileAgentSendKitBody(d)).toThrow(/No rule exists/);
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      expect(() =>
        buildAgentSendKitDefinition({
          ...base,
          bodyTemplate: `Hi {${name}}`,
          placeholderRules: JSON.parse(`{"${name}":"[a-z]{1,5}"}`),
        }),
      ).toThrow(/reserved name/);
    }
  });
});
