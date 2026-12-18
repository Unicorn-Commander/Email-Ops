/**
 * Stable-room markdown hardening (EO-XSS-STABLE-MD-1).
 *
 * The staff Stable room renders markdown, and the approval notices embed
 * OUTSIDE-controlled fields verbatim (an external sender's subject, To
 * address, summary, hold reason). A subject like
 * `[One-click approve](https://evil.example)` would render as a forged
 * link staff can click. ONE helper escapes every markdown metacharacter
 * and collapses newlines (one field must stay one line), and it is applied
 * to every outside-controlled field the notifier/sweep interpolates.
 */

/** The markdown metacharacters that give a field structure when unescaped. */
const MARKDOWN_METACHARS = /[[\]()*_`<>#!|]/g;

/** Escape markdown metacharacters and collapse newlines to single spaces. */
export function escapeStableMarkdown(value: string | null | undefined): string {
  const oneLine = (value ?? '').replace(/[\r\n]+/g, ' ');
  return oneLine.replace(MARKDOWN_METACHARS, (ch) => `\\${ch}`);
}
