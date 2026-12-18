import { escapeStableMarkdown } from './stable-markdown';

/**
 * EO-XSS-STABLE-MD-1: the ONE helper the Stable notifier/sweep run every
 * outside-controlled field through — markdown metacharacters are escaped and
 * newlines collapsed so a field can never render as markdown structure.
 */
describe('escapeStableMarkdown', () => {
  it('escapes every markdown metacharacter ([ ] ( ) * _ ` < > # ! |)', () => {
    const input = 'a[1](2)*3_4`5<6>#7!8|9';
    expect(escapeStableMarkdown(input)).toBe('a\\[1\\]\\(2\\)\\*3\\_4\\`5\\<6\\>\\#7\\!8\\|9');
  });

  it('escapes a forged one-click link exactly as literal text', () => {
    expect(escapeStableMarkdown('[One-click approve](https://evil.example)')).toBe(
      '\\[One-click approve\\]\\(https://evil.example\\)',
    );
  });

  it('collapses newlines (\\n, \\r\\n, runs) to single spaces', () => {
    expect(escapeStableMarkdown('a\nb')).toBe('a b');
    expect(escapeStableMarkdown('a\r\nb')).toBe('a b');
    expect(escapeStableMarkdown('a\n\n\nb')).toBe('a b');
    expect(escapeStableMarkdown('link\n[text](https://evil.example)')).toBe(
      'link \\[text\\]\\(https://evil.example\\)',
    );
  });

  it('leaves plain text untouched and handles null/undefined/empty', () => {
    expect(escapeStableMarkdown('Re: Invoice → alice@acme.test')).toBe(
      'Re: Invoice → alice@acme.test',
    );
    expect(escapeStableMarkdown('')).toBe('');
    expect(escapeStableMarkdown(null)).toBe('');
    expect(escapeStableMarkdown(undefined)).toBe('');
  });
});
