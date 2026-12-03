import { buildAgentSendKitDefinition } from '../email/agent-send-kit';
import { placeholderRulesSchema } from './mcp.service';
import { MCP_MANIFEST_CATALOG } from './mcp-manifest.catalog';

const base = {
  subjects: ['s'],
  recipients: ['a@example.com'],
  fromAddress: 'o@example.org',
  capPerDay: 1,
};

// EO-ABUSE-2 F2: an MCP-shaped placeholder_rules input honours the group allowance.
describe('MCP placeholder_rules edge schema', () => {
  const metro = (n: number, len: number) =>
    `(${Array.from({ length: n }, (_, i) => `M${String(i).padStart(2, '0')}${'x'.repeat(len)}`).join('|')})`;

  it('accepts a ~1 KB metro alternation rule', () => {
    const rule = metro(32, 27);
    expect(rule.length).toBeGreaterThan(900);
    expect(rule.length).toBeLessThanOrEqual(1024);
    expect(placeholderRulesSchema.safeParse({ metro: rule }).success).toBe(true);
  });

  it('accepts the live short group rules', () => {
    expect(
      placeholderRulesSchema.safeParse({
        program: '(CalSavers|MyCTSavings|NY Secure Choice|OregonSaves)',
        threshold: '(1|5|10)',
      }).success,
    ).toBe(true);
  });

  it('refuses a non-group rule over 64 chars, even with an escaped paren', () => {
    expect(placeholderRulesSchema.safeParse({ a: 'a'.repeat(65) }).success).toBe(false);
    expect(placeholderRulesSchema.safeParse({ a: '\\(' + 'a'.repeat(64) }).success).toBe(false);
  });

  it('refuses a source over 1024 and more than 32 rules', () => {
    expect(placeholderRulesSchema.safeParse({ a: metro(32, 40) }).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`r${i}`, 'a']));
    expect(placeholderRulesSchema.safeParse(many).success).toBe(false);
  });

  it('the manifest advertises the group form and the 1024 source cap', () => {
    const text = JSON.stringify(MCP_MANIFEST_CATALOG);
    expect(text).toContain('ONE group of 2-32 plain literals');
    expect(text).not.toMatch(/"additionalProperties":\{"type":"string","maxLength":64\}/);
  });

  it('EO-ABUSE-3-2: the manifest teaches the thousands-number repeat group form', () => {
    const text = JSON.stringify(MCP_MANIFEST_CATALOG);
    expect(text).toContain('thousands-number repeat group');
    expect(text).toContain('(,[0-9]{3})*');
  });

  it('EO-ABUSE-3: the refusal text names the thousands-number repeat group', () => {
    expect(() =>
      buildAgentSendKitDefinition({
        ...base,
        bodyTemplate: 'Hi {x}',
        placeholderRules: { x: 'a+'.repeat(1) },
      }),
    ).toThrow(/thousands-number repeat group/);
  });
});
