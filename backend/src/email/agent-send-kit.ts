import { createHash } from 'crypto';
import { normalizeAddress } from './autonomy';

export const DEFAULT_PLACEHOLDER_RULES = {
  first_name: String.raw`[\p{L}][\p{L}' .-]{0,39}`,
  token: '[0-9a-f]{16}',
} as const;

export const AGENT_SEND_KIT_REFUSAL_REASONS = [
  'kit_missing',
  'kit_not_approved',
  'kit_rejected',
  'kit_expired',
  'kit_returned',
  'kit_superseded',
  'from_mismatch',
  'extra_recipients',
  'attachments_not_allowed',
  'recipient_not_in_kit',
  'subject_not_in_kit',
  'body_mismatch',
  'cap_reached',
] as const;

export type AgentSendKitRefusalReason = (typeof AGENT_SEND_KIT_REFUSAL_REASONS)[number];

export interface AgentSendKitDefinitionInput {
  bodyTemplate: string;
  placeholderRules?: Record<string, string>;
  optionalLines?: number[];
  subjects: string[];
  recipients: string[];
  fromAddress: string;
  capPerDay: number;
}

export interface AgentSendKitDefinition {
  bodyTemplate: string;
  placeholderRules: Record<string, string>;
  optionalLines: number[];
  subjects: string[];
  recipients: string[];
  recipientHashes: string[];
  fromAddress: string;
  capPerDay: number;
}

export type AgentSendKitStateValue =
  | 'PROPOSED'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'RETURNED'
  | 'SUPERSEDED';

export interface AgentSendKitRecord extends AgentSendKitDefinition {
  state?: AgentSendKitStateValue;
  expiresAt: Date;
}

export interface AgentSendKitMessage {
  fromAddress: string | null;
  toAddress: string | null;
  toAddresses: string[];
  ccAddresses: string[];
  bccAddresses: string[];
  subject: string | null;
  body: string | null;
  attachments: unknown;
}

const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function plainTextBodySha256(body: string): string {
  return sha256Hex(body);
}

export function recipientHash(address: string): string {
  return sha256Hex(normalizeAddress(address));
}

export function normalizeCrLf(value: string): string {
  return value.replace(/\r\n/g, '\n');
}

/** Longest agent body evaluated against a kit; matches the 100000-char template cap. */
export const AGENT_SEND_KIT_MAX_BODY_CHARS = 100000;
const MAX_RULE_SOURCE_CHARS = 200;
const MAX_RULE_REPEAT = 200;
const MAX_RULE_QUANTIFIERS = 4;

/**
 * EO-ABUSE-1a: a placeholder rule is spliced into one regex that runs on the
 * event loop, so only a linear-safe subset is accepted: literals, `.`, classes,
 * \d \w \s (and negations), \p{..}, and a bounded {m,n} / {n} / ? quantifier
 * (n <= 200) on a single atom. No groups, alternation, anchors, lookarounds,
 * backreferences, unbounded * or +, and no quantifier on a quantifier.
 */
export interface RuleAtom {
  /** Source of one literal, `.`, class or escape; tested against one code point. */
  src: string;
  lo: number;
  hi: number;
}

/** Parse a rule into single-atom items, or null when it is outside the safe subset. */
export function parsePlaceholderRule(rule: string): RuleAtom[] | null {
  if (rule.length === 0 || rule.length > MAX_RULE_SOURCE_CHARS) return null;
  const escapeAt = (i: number): number => {
    // returns index after a single escape starting at rule[i] === '\\', or -1
    const c = rule[i + 1];
    if (c === undefined) return -1;
    if ('dwsDWS'.includes(c) || /[\\^$.*+?()[\]{}|/-]/.test(c)) return i + 2;
    if (c === 'p' || c === 'P') {
      const m = /^\{[A-Za-z_=]{1,40}\}/.exec(rule.slice(i + 2));
      return m ? i + 2 + m[0].length : -1;
    }
    return -1;
  };
  const atoms: RuleAtom[] = [];
  let i = 0;
  let quantifiers = 0;
  while (i < rule.length) {
    const start = i;
    const c = rule[i];
    if (c === '\\') {
      i = escapeAt(i);
      if (i < 0) return null;
    } else if (c === '[') {
      i += 1;
      if (rule[i] === '^') i += 1;
      let items = 0;
      while (i < rule.length && rule[i] !== ']') {
        if (rule[i] === '[') return null;
        if (rule[i] === '\\') {
          i = escapeAt(i);
          if (i < 0) return null;
        } else {
          i += 1;
        }
        items += 1;
      }
      if (rule[i] !== ']' || items === 0) return null;
      i += 1;
    } else if ('^$*+?(){}|]'.includes(c)) {
      return null;
    } else {
      i += c.codePointAt(0)! > 0xffff ? 2 : 1;
    }
    const src = rule.slice(start, i);
    let lo = 1;
    let hi = 1;
    const q = rule[i];
    if (q === '?') {
      lo = 0;
      i += 1;
    } else if (q === '{') {
      const m = /^\{(\d{1,3})(?:,(\d{1,3}))?\}/.exec(rule.slice(i));
      if (!m) return null;
      lo = Number(m[1]);
      hi = m[2] === undefined ? lo : Number(m[2]);
      if (hi > MAX_RULE_REPEAT || lo > hi || hi === 0) return null;
      i += m[0].length;
    }
    if (q === '?' || q === '{') {
      quantifiers += 1;
      if (quantifiers > MAX_RULE_QUANTIFIERS) return null;
      if (i < rule.length && '?*+{'.includes(rule[i])) return null;
    }
    atoms.push({ src, lo, hi });
  }
  return atoms;
}

export function isSafePlaceholderRule(rule: string): boolean {
  return parsePlaceholderRule(rule) !== null;
}

function sortedRules(raw: Record<string, string> | undefined): Record<string, string> {
  const source = raw === undefined ? DEFAULT_PLACEHOLDER_RULES : raw;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('placeholder_rules must be an object of name to regular-expression source.');
  }
  const entries = Object.entries(source).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const result: Record<string, string> = {};
  for (const [name, rule] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof rule !== 'string') {
      throw new Error('placeholder_rules contains an invalid entry.');
    }
    if (!isSafePlaceholderRule(rule)) {
      throw new Error(
        `placeholder_rules.${name} must be literals, character classes, \\d \\w \\s and bounded {m,n} (n <= 200) quantifiers only.`,
      );
    }
    try {
      // Validate the source now so a human cannot approve a kit that can never
      // be evaluated by the agent approval guard.
      new RegExp(rule, 'u');
    } catch {
      throw new Error(`placeholder_rules.${name} is not a valid regular expression.`);
    }
    result[name] = rule;
  }
  return result;
}

function validateOptionalLines(bodyTemplate: string, optionalLines: number[]): void {
  const normalized = normalizeCrLf(bodyTemplate);
  const lines = normalized.split('\n');
  const seen = new Set<number>();
  for (const lineNumber of optionalLines) {
    if (!Number.isInteger(lineNumber) || lineNumber < 0 || seen.has(lineNumber)) {
      throw new Error('optional_lines must contain unique non-negative template line numbers.');
    }
    seen.add(lineNumber);
    if (lineNumber >= lines.length) {
      throw new Error('optional_lines contains a line outside body_template.');
    }
    const lineStart = lines
      .slice(0, lineNumber)
      .reduce((total, line) => total + line.length + 1, 0);
    if (!normalized.slice(lineStart + lines[lineNumber].length).startsWith('\n\n')) {
      throw new Error('Each optional line must be followed by one blank line.');
    }
    if (seen.has(lineNumber + 1)) {
      throw new Error('optional_lines cannot include the blank line after another optional line.');
    }
  }
}

export function buildAgentSendKitDefinition(
  input: AgentSendKitDefinitionInput,
): AgentSendKitDefinition {
  if (typeof input.bodyTemplate !== 'string') throw new Error('body_template is required.');
  if (!Array.isArray(input.subjects) || input.subjects.length === 0) {
    throw new Error('subjects must contain at least one subject.');
  }
  if (!Array.isArray(input.recipients) || input.recipients.length === 0) {
    throw new Error('recipients must contain at least one address.');
  }
  if (!input.fromAddress || !input.fromAddress.trim()) throw new Error('from_address is required.');
  if (!Number.isInteger(input.capPerDay) || input.capPerDay < 0) {
    throw new Error('cap_per_day must be a non-negative integer.');
  }
  const optionalLines = input.optionalLines ? [...input.optionalLines] : [];
  const placeholderRules = sortedRules(input.placeholderRules);
  validateOptionalLines(input.bodyTemplate, optionalLines);
  if (
    (input.bodyTemplate.match(PLACEHOLDER_RE) ?? []).length > AGENT_SEND_KIT_MAX_PLACEHOLDER_USES
  ) {
    throw new Error(
      `body_template may use at most ${AGENT_SEND_KIT_MAX_PLACEHOLDER_USES} placeholders.`,
    );
  }
  const recipients = input.recipients.map((address) => {
    if (typeof address !== 'string' || !normalizeAddress(address)) {
      throw new Error('recipients must contain non-empty addresses.');
    }
    return normalizeAddress(address);
  });
  return {
    bodyTemplate: input.bodyTemplate,
    placeholderRules,
    optionalLines,
    subjects: [...input.subjects],
    recipients,
    recipientHashes: recipients.map(recipientHash).sort(),
    fromAddress: input.fromAddress.trim(),
    capPerDay: input.capPerDay,
  };
}

/** The fixed-property-order JSON bound to a human's approval. */
export function agentSendKitTemplateSha256(definition: AgentSendKitDefinition): string {
  return sha256Hex(
    JSON.stringify({
      bodyTemplate: definition.bodyTemplate,
      placeholderRules: definition.placeholderRules,
      optionalLines: definition.optionalLines,
      subjects: definition.subjects,
      recipientHashes: [...definition.recipientHashes].sort(),
      fromAddress: definition.fromAddress,
      capPerDay: definition.capPerDay,
    }),
  );
}

/**
 * EO-ABUSE-1-F1: the body is matched by a linear-time position-set matcher, not
 * a spliced RegExp, so no combination of accepted rules can backtrack. Every
 * rule is a sequence of single-atom items (see parsePlaceholderRule), so the
 * whole template is a flat sequence of literal / bounded-atom / optional items.
 */
type KitItem =
  | { kind: 'lit'; chars: string[] }
  | { kind: 'atom'; test: RegExp; lo: number; hi: number }
  | { kind: 'opt'; items: KitItem[] };

/** Most placeholder uses in one template; each costs one O(body) pass per atom. */
export const AGENT_SEND_KIT_MAX_PLACEHOLDER_USES = 64;

function litItem(text: string): KitItem[] {
  return text.length === 0 ? [] : [{ kind: 'lit', chars: Array.from(text) }];
}

function templateItems(value: string, rules: Record<string, string>): KitItem[] {
  let cursor = 0;
  const items: KitItem[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(PLACEHOLDER_RE.source, 'g');
  while ((match = re.exec(value)) !== null) {
    items.push(...litItem(value.slice(cursor, match.index)));
    const rule = rules[match[1]];
    if (rule === undefined) throw new Error(`No rule exists for placeholder ${match[1]}.`);
    const atoms = parsePlaceholderRule(rule);
    // Fail closed: a stored kit approved before EO-ABUSE-1a may hold an unsafe rule.
    if (!atoms) throw new Error('Unsafe placeholder rule.');
    for (const atom of atoms) {
      items.push({
        kind: 'atom',
        test: new RegExp(`^(?:${atom.src})$`, 'u'),
        lo: atom.lo,
        hi: atom.hi,
      });
    }
    cursor = match.index + match[0].length;
  }
  items.push(...litItem(value.slice(cursor)));
  return items;
}

export type AgentSendKitBodyMatcher = (body: string) => boolean;

export function compileAgentSendKitBody(
  definition: AgentSendKitDefinition,
): AgentSendKitBodyMatcher {
  const normalized = normalizeCrLf(definition.bodyTemplate);
  const lines = normalized.split('\n');
  validateOptionalLines(normalized, definition.optionalLines);
  for (const rule of Object.values(definition.placeholderRules)) {
    if (!isSafePlaceholderRule(rule)) throw new Error('Unsafe placeholder rule.');
  }
  if ((normalized.match(PLACEHOLDER_RE) ?? []).length > AGENT_SEND_KIT_MAX_PLACEHOLDER_USES) {
    throw new Error(
      `body_template may use at most ${AGENT_SEND_KIT_MAX_PLACEHOLDER_USES} placeholders.`,
    );
  }
  const optional = new Set(definition.optionalLines);
  const items: KitItem[] = [];
  for (let line = 0; line < lines.length; ) {
    if (optional.has(line)) {
      items.push({
        kind: 'opt',
        items: [...templateItems(lines[line], definition.placeholderRules), ...litItem('\n\n')],
      });
      line += 2;
      continue;
    }
    items.push(...templateItems(lines[line], definition.placeholderRules));
    if (line < lines.length - 1) items.push(...litItem('\n'));
    line += 1;
  }
  return (body) => {
    const chars = Array.from(body);
    const cache = new Map<RegExp, Map<string, boolean>>();
    const ok = (test: RegExp, ch: string): boolean => {
      let m = cache.get(test);
      if (!m) cache.set(test, (m = new Map()));
      let r = m.get(ch);
      if (r === undefined) m.set(ch, (r = test.test(ch)));
      return r;
    };
    const n = chars.length;
    // Sorted unique positions reachable after the items consumed so far.
    const run = (list: KitItem[], start: number[]): number[] => {
      let set = start;
      for (const item of list) {
        if (set.length === 0) return set;
        if (item.kind === 'lit') {
          const len = item.chars.length;
          set = set
            .filter((s) => {
              if (s + len > n) return false;
              for (let k = 0; k < len; k++) if (chars[s + k] !== item.chars[k]) return false;
              return true;
            })
            .map((s) => s + len);
        } else if (item.kind === 'opt') {
          const taken = run(item.items, set);
          const merged = new Set<number>(set);
          for (const p of taken) merged.add(p);
          set = [...merged].sort((x, y) => x - y);
        } else {
          // runLen[i]: how many consecutive atom matches start at i (capped at hi).
          const from = set[0];
          const runLen = new Int32Array(n + 2);
          for (let i = n - 1; i >= from; i--) {
            runLen[i] = ok(item.test, chars[i]) ? Math.min(runLen[i + 1] + 1, item.hi) : 0;
          }
          const diff = new Int32Array(n + 3);
          for (const s of set) {
            const maxEnd = s + runLen[s];
            if (s + item.lo > maxEnd) continue;
            diff[s + item.lo] += 1;
            diff[maxEnd + 1] -= 1;
          }
          const next: number[] = [];
          let acc = 0;
          for (let p = from; p <= n; p++) {
            acc += diff[p];
            if (acc > 0) next.push(p);
          }
          set = next;
        }
      }
      return set;
    };
    const end = run(items, [0]);
    return end.length > 0 && end[end.length - 1] === n;
  };
}

export function agentSendKitBodyMatches(
  definition: AgentSendKitDefinition,
  body: string | null,
): boolean {
  if (body === null || body.length > AGENT_SEND_KIT_MAX_BODY_CHARS) return false;
  try {
    return compileAgentSendKitBody(definition)(normalizeCrLf(body));
  } catch {
    return false;
  }
}

function normalizedSubject(subject: string): string {
  return subject
    .trim()
    .replace(/^(?:fwd:|fw:|re:)\s*/i, '')
    .trim()
    .toLowerCase();
}

export interface AgentSendKitCheckInput {
  message: AgentSendKitMessage;
  kit: AgentSendKitRecord | null;
  sentToday: number;
  now?: Date;
}

export function agentSendKitRefusalReason(
  input: AgentSendKitCheckInput,
): AgentSendKitRefusalReason | null {
  const { message, kit } = input;
  if (!kit) return 'kit_missing';
  if (kit.state === 'EXPIRED') return 'kit_expired';
  if (kit.state === 'RETURNED') return 'kit_returned';
  if (kit.state === 'SUPERSEDED') return 'kit_superseded';
  if (kit.state === 'REJECTED') return 'kit_rejected';
  if (kit.state !== undefined && kit.state !== 'APPROVED') return 'kit_not_approved';
  const now = input.now ?? new Date();
  if (!Number.isFinite(kit.expiresAt.getTime()) || kit.expiresAt <= now) return 'kit_expired';
  if (normalizeAddress(message.fromAddress ?? '') !== normalizeAddress(kit.fromAddress)) {
    return 'from_mismatch';
  }
  const to = message.toAddresses?.length
    ? message.toAddresses
    : message.toAddress
      ? [message.toAddress]
      : [];
  if (to.length !== 1 || message.ccAddresses.length !== 0 || message.bccAddresses.length !== 0) {
    return 'extra_recipients';
  }
  if (
    message.attachments !== null &&
    message.attachments !== undefined &&
    (!Array.isArray(message.attachments) || message.attachments.length > 0)
  ) {
    return 'attachments_not_allowed';
  }
  if (!kit.recipientHashes.includes(recipientHash(to[0]))) return 'recipient_not_in_kit';
  const subject = message.subject ?? '';
  if (!kit.subjects.some((allowed) => normalizedSubject(allowed) === normalizedSubject(subject))) {
    return 'subject_not_in_kit';
  }
  const definition: AgentSendKitDefinition = {
    bodyTemplate: kit.bodyTemplate,
    placeholderRules: kit.placeholderRules,
    optionalLines: kit.optionalLines,
    subjects: kit.subjects,
    recipients: kit.recipients,
    recipientHashes: kit.recipientHashes,
    fromAddress: kit.fromAddress,
    capPerDay: kit.capPerDay,
  };
  if (!agentSendKitBodyMatches(definition, message.body)) return 'body_mismatch';
  if (input.sentToday >= kit.capPerDay) return 'cap_reached';
  return null;
}
