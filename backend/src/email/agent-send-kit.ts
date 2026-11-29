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
  /** Re-validating a STORED definition: skips the new-input size and unused-rule limits. */
  allowUnusedRules?: boolean;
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

/**
 * Longest agent body evaluated against a kit (EO-ABUSE-1-F1). A longer body is
 * a no-match (fail closed) before any matching work, so cost is bounded by
 * MAX_ATOMS x this cap.
 */
export const AGENT_SEND_KIT_MAX_BODY_CHARS = 20000;
/** EO-ABUSE-1-B2: the rule map is small input, bounded before anything compiles it. */
export const AGENT_SEND_KIT_MAX_RULES = 32;
export const AGENT_SEND_KIT_MAX_RULE_SOURCE_CHARS = 64;
export const AGENT_SEND_KIT_MAX_RULE_BYTES = 2048;
// Evaluation (stored rows) accepts rules up to 200 chars; only NEW input is capped at 64 (B2).
const MAX_RULE_SOURCE_CHARS = 200;
const MAX_RULE_REPEAT = 200;
const MAX_RULE_QUANTIFIERS = 4;

/**
 * EO-ABUSE-1a: a placeholder rule is spliced into one regex that runs on the
 * event loop, so only a linear-safe subset is accepted: literals, `.`, classes,
 * \d \w \s (and negations), \p{..}, and a bounded {m,n} / {n} / ? quantifier
 * (n <= 200) on a single atom, plus (EO-ABUSE-2a) one group of 2..32 plain
 * literal alternatives, plus (EO-ABUSE-2 F9) one thousands-number repeat group
 * (L[class]{n})* or (L[class]{n}){0,k} (k <= 8) — its * is that bounded repeat,
 * NOT an unbounded one. No other groups, alternation, anchors, lookarounds,
 * backreferences, unbounded * or +, and no quantifier on a quantifier.
 */
export interface RuleAtom {
  /** Source of one literal, `.`, class or escape; tested against one code point. */
  src: string;
  lo: number;
  hi: number;
  /** EO-ABUSE-2a: set for a literal-alternation group; `src` is then the group source. */
  alts?: string[];
  /**
   * EO-ABUSE-2 F9: `(L[class]{n})*` or `(L[class]{n}){0,k}`: one literal char L
   * (not in the class) then a class of exactly n chars, repeated 0..k (k <= 8).
   */
  rep?: { lit: string; cls: string; n: number; k: number };
}

export const AGENT_SEND_KIT_MAX_REP_GROUPS = 8;
export const AGENT_SEND_KIT_MAX_REP_COUNT = 16;
const REP_GROUP_RE =
  /^\(([A-Za-z0-9 ,.'&/-])(\[(?:\^?(?:[A-Za-z0-9 ,.'&/]-[A-Za-z0-9 ,.'&/]|[A-Za-z0-9 ,.'&/]|\\[dws])+)\]|\\[dws])\{(\d{1,2})\}\)(?:\*|\{0,(\d)\})/;

/** Parse the F9 repeated-group form at rule[i]; null when it is not that form. */
function parseRepGroup(rule: string, i: number): { atom: RuleAtom; end: number } | null {
  const m = REP_GROUP_RE.exec(rule.slice(i, i + 80));
  if (!m) return null;
  const n = Number(m[3]);
  const k = m[4] === undefined ? AGENT_SEND_KIT_MAX_REP_GROUPS : Number(m[4]);
  if (n < 1 || n > AGENT_SEND_KIT_MAX_REP_COUNT || k < 1 || k > AGENT_SEND_KIT_MAX_REP_GROUPS) {
    return null;
  }
  let inClass: boolean;
  try {
    inClass = new RegExp(`^(?:${m[2]})$`, 'u').test(m[1]);
  } catch {
    return null;
  }
  // The literal must not be a class member, so iterations cannot overlap.
  if (inClass) return null;
  return {
    atom: { src: m[0], lo: 0, hi: 1, rep: { lit: m[1], cls: m[2], n, k } },
    end: i + m[0].length,
  };
}

/** EO-ABUSE-2a: the one group form accepted: 2..32 plain literals, each <= 64 chars. */
export const AGENT_SEND_KIT_MAX_ALTERNATIVES = 32;
export const AGENT_SEND_KIT_MAX_ALTERNATIVE_CHARS = 64;
/** Longest rule that holds an alternation group. */
export const AGENT_SEND_KIT_MAX_ALT_RULE_CHARS = 1024;
const ALTERNATIVE_RE = /^[A-Za-z0-9 ,.'&/-]+$/;

/** Parse a rule into single-atom items, or null when it is outside the safe subset. */
export function parsePlaceholderRule(rule: string): RuleAtom[] | null {
  if (rule.length === 0 || rule.length > AGENT_SEND_KIT_MAX_ALT_RULE_CHARS) return null;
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
  let groups = 0;
  while (i < rule.length) {
    const start = i;
    const c = rule[i];
    if (c === '(') {
      const repGroup = parseRepGroup(rule, i);
      if (repGroup) {
        if (++groups > 1) return null;
        atoms.push(repGroup.atom);
        i = repGroup.end;
        if (i < rule.length && '?*+{'.includes(rule[i])) return null;
        continue;
      }
      // One top-level group of plain literals; a nested group, metacharacter or
      // quantifier anywhere in it fails ALTERNATIVE_RE or the checks below.
      const close = rule.indexOf(')', i);
      if (close < 0 || ++groups > 1) return null;
      const alts = rule.slice(i + 1, close).split('|');
      if (alts.length < 2 || alts.length > AGENT_SEND_KIT_MAX_ALTERNATIVES) return null;
      for (const alt of alts) {
        if (alt.length > AGENT_SEND_KIT_MAX_ALTERNATIVE_CHARS || !ALTERNATIVE_RE.test(alt)) {
          return null;
        }
      }
      i = close + 1;
      if (i < rule.length && '?*+{'.includes(rule[i])) return null;
      atoms.push({ src: rule.slice(start, i), lo: 1, hi: 1, alts });
      continue;
    }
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
          i += rule.codePointAt(i)! > 0xffff ? 2 : 1;
        }
        items += 1;
      }
      if (rule[i] !== ']' || items === 0) return null;
      i += 1;
    } else if ('^$*+?(){}|]'.includes(c)) {
      return null;
    } else {
      i += rule.codePointAt(i)! > 0xffff ? 2 : 1;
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
  // EO-ABUSE-2 F1: the long allowance belongs to the parsed shape (a group), not
  // to a `(` substring, which `\(` or `[(]` would also contain.
  if (rule.length > MAX_RULE_SOURCE_CHARS && !atoms.some((a) => a.alts)) return null;
  return atoms;
}

export function isSafePlaceholderRule(rule: string): boolean {
  return parsePlaceholderRule(rule) !== null;
}

/** True when the rule parses and holds the one literal-alternation group (the only long form). */
export function holdsAlternationGroup(rule: string): boolean {
  return parsePlaceholderRule(rule)?.some((a) => a.alts) === true;
}

/** Size check of a raw rule map; cheap enough to run before any parsing (DTO and build). */
export function assertPlaceholderRulesSize(raw: unknown): void {
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('placeholder_rules must be an object of name to regular-expression source.');
  }
  let count = 0;
  let bytes = 0;
  for (const key in raw as Record<string, unknown>) {
    const rule = (raw as Record<string, unknown>)[key];
    count += 1;
    if (count > AGENT_SEND_KIT_MAX_RULES) {
      throw new Error(`placeholder_rules may hold at most ${AGENT_SEND_KIT_MAX_RULES} rules.`);
    }
    if (typeof rule !== 'string' || rule.length > AGENT_SEND_KIT_MAX_ALT_RULE_CHARS) {
      throw new Error(
        `placeholder_rules.${key.slice(0, 40)} must be a string of at most ${AGENT_SEND_KIT_MAX_RULE_SOURCE_CHARS} characters (${AGENT_SEND_KIT_MAX_ALT_RULE_CHARS} for a rule with one literal-alternation group).`,
      );
    }
    if (rule.length > AGENT_SEND_KIT_MAX_RULE_SOURCE_CHARS && !holdsAlternationGroup(rule)) {
      throw new Error(
        `placeholder_rules.${key.slice(0, 40)} must be a string of at most ${AGENT_SEND_KIT_MAX_RULE_SOURCE_CHARS} characters unless it holds one literal-alternation group (then at most ${AGENT_SEND_KIT_MAX_ALT_RULE_CHARS}).`,
      );
    }
    bytes += Buffer.byteLength(key) + Buffer.byteLength(rule);
    if (bytes > AGENT_SEND_KIT_MAX_RULE_BYTES) {
      throw new Error(
        `placeholder_rules may total at most ${AGENT_SEND_KIT_MAX_RULE_BYTES} bytes.`,
      );
    }
  }
}

const RESERVED_RULE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function sortedRules(
  raw: Record<string, string> | undefined,
  bodyTemplate: string,
  subjects: string[],
  allowUnused: boolean,
): Record<string, string> {
  // Size and unused-rule limits bind NEW input only; a stored row re-validates
  // with allowUnused (the evaluation budgets still apply).
  if (!allowUnused) assertPlaceholderRulesSize(raw);
  const source = raw === undefined ? DEFAULT_PLACEHOLDER_RULES : raw;
  if (raw !== undefined && !allowUnused) {
    // EO-ABUSE-1-B2: a rule the template never references is dead weight an
    // attacker can pad; refuse it instead of storing and re-compiling it.
    const used = new Set(
      [bodyTemplate, ...(Array.isArray(subjects) ? subjects : [])]
        .filter((t): t is string => typeof t === 'string')
        .flatMap((t) => t.match(PLACEHOLDER_RE) ?? [])
        .map((m) => m.slice(1, -1)),
    );
    for (const name of Object.keys(raw)) {
      if (!used.has(name)) {
        throw new Error(`placeholder_rules.${name.slice(0, 40)} is not used by body_template.`);
      }
    }
  }
  const entries = Object.entries(source).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const result: Record<string, string> = Object.create(null);
  for (const [name, rule] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof rule !== 'string') {
      throw new Error('placeholder_rules contains an invalid entry.');
    }
    // EO-ABUSE-1-R6-3: names that collide with Object.prototype are refused on new input.
    if (!allowUnused && RESERVED_RULE_NAMES.has(name)) {
      throw new Error(`placeholder_rules.${name} is a reserved name.`);
    }
    if (!isSafePlaceholderRule(rule)) {
      throw new Error(
        `placeholder_rules.${name} must be literals, character classes, \\d \\w \\s, bounded {m,n} (n <= 200) quantifiers, one group of 2-32 plain literals separated by | ((a|b)), or one thousands-number repeat group such as (,[0-9]{3})* or (,[0-9]{3}){0,8} (a literal then a class of n chars, repeated 0..8) only.`,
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
  const placeholderRules = sortedRules(
    input.placeholderRules,
    input.bodyTemplate,
    input.subjects,
    input.allowUnusedRules === true,
  );
  if (optionalLines.length > AGENT_SEND_KIT_MAX_OPTIONAL_LINES) {
    throw new Error(`optional_lines may hold at most ${AGENT_SEND_KIT_MAX_OPTIONAL_LINES} lines.`);
  }
  validateOptionalLines(input.bodyTemplate, optionalLines);
  // EO-ABUSE-1-R3-2: literal text alone longer than the body cap can never match.
  if (input.bodyTemplate.replace(PLACEHOLDER_RE, '').length > AGENT_SEND_KIT_MAX_BODY_CHARS) {
    throw new Error(
      `body_template literal text may be at most ${AGENT_SEND_KIT_MAX_BODY_CHARS} characters.`,
    );
  }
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
  const definition: AgentSendKitDefinition = {
    bodyTemplate: input.bodyTemplate,
    placeholderRules,
    optionalLines,
    subjects: [...input.subjects],
    recipients,
    recipientHashes: recipients.map(recipientHash).sort(),
    fromAddress: input.fromAddress.trim(),
    capPerDay: input.capPerDay,
  };
  // EO-ABUSE-1-F2: the same compile (budgets, width) the evaluator runs, so a kit
  // that could never match, or is too costly to match, cannot be built or approved.
  compileAgentSendKitBody(definition);
  return definition;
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
  | { kind: 'lit'; cps: number[] }
  | { kind: 'atom'; src: string; test: RegExp; lo: number; hi: number }
  | { kind: 'alt'; alts: number[][] }
  | { kind: 'rep'; lit: number; cls: Extract<KitItem, { kind: 'atom' }>; n: number; k: number }
  | { kind: 'opt'; items: KitItem[] };

/** Most optional lines in one kit; each costs one O(body) merge. */
export const AGENT_SEND_KIT_MAX_OPTIONAL_LINES = 32;
/**
 * Most atoms (fixed or variable width) in one expanded template; each costs one
 * O(body) pass, so this bounds time and transient memory per match (F1b).
 */
export const AGENT_SEND_KIT_MAX_ATOMS = 400;

/** Most placeholder uses in one template; each costs one O(body) pass per atom. */
export const AGENT_SEND_KIT_MAX_PLACEHOLDER_USES = 64;

function atomTest(tests: Map<string, RegExp>, src: string): RegExp {
  let re = tests.get(src);
  if (!re) tests.set(src, (re = new RegExp(`^(?:${src})$`, 'u')));
  return re;
}

function litItem(text: string): KitItem[] {
  return text.length === 0
    ? []
    : [{ kind: 'lit', cps: Array.from(text, (c) => c.codePointAt(0) as number) }];
}

/** Merge adjacent literals so the item count is bounded by the atom count, not the line count. */
function pushItems(out: KitItem[], more: KitItem[]): void {
  for (const item of more) {
    const last = out[out.length - 1];
    if (item.kind === 'lit' && last && last.kind === 'lit') {
      last.cps = last.cps.concat(item.cps);
    } else {
      out.push(item);
    }
  }
}

function templateItems(
  value: string,
  rules: Record<string, string>,
  tests: Map<string, RegExp>,
): KitItem[] {
  let cursor = 0;
  const items: KitItem[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(PLACEHOLDER_RE.source, 'g');
  while ((match = re.exec(value)) !== null) {
    pushItems(items, litItem(value.slice(cursor, match.index)));
    // Own-property lookup: `{__proto__}` must not resolve to Object.prototype (NEW-7).
    const rule = Object.prototype.hasOwnProperty.call(rules, match[1])
      ? rules[match[1]]
      : undefined;
    if (rule === undefined) throw new Error(`No rule exists for placeholder ${match[1]}.`);
    const atoms = parsePlaceholderRule(rule);
    // Fail closed: a stored kit approved before EO-ABUSE-1a may hold an unsafe rule.
    if (!atoms) throw new Error('Unsafe placeholder rule.');
    for (const atom of atoms) {
      if (atom.rep) {
        items.push({
          kind: 'rep',
          lit: atom.rep.lit.codePointAt(0) as number,
          cls: {
            kind: 'atom',
            src: atom.rep.cls,
            test: atomTest(tests, atom.rep.cls),
            lo: 1,
            hi: 1,
          },
          n: atom.rep.n,
          k: atom.rep.k,
        });
        continue;
      }
      if (atom.alts) {
        items.push({
          kind: 'alt',
          alts: atom.alts.map((a) => Array.from(a, (ch) => ch.codePointAt(0) as number)),
        });
        continue;
      }
      items.push({
        kind: 'atom',
        src: atom.src,
        test: atomTest(tests, atom.src),
        lo: atom.lo,
        hi: atom.hi,
      });
    }
    cursor = match.index + match[0].length;
  }
  pushItems(items, litItem(value.slice(cursor)));
  return items;
}

/** Most distinct variable-width atom sources in one kit (EO-ABUSE-1-B1). */
export const AGENT_SEND_KIT_MAX_VARIABLE_SOURCES = 16;
/** Most distinct atom sources of any width in one kit. */
export const AGENT_SEND_KIT_MAX_DISTINCT_SOURCES = 64;

interface KitShape {
  atoms: number;
  minWidth: number;
  variable: Set<string>;
  distinct: Set<string>;
}

/** UTF-16 units, the unit the body cap counts (an atom is at least one unit). */
function litUnits(cps: number[]): number {
  return cps.reduce((n, cp) => n + (cp > 0xffff ? 2 : 1), 0);
}

function walkShape(items: KitItem[], shape: KitShape): void {
  for (const item of items) {
    if (item.kind === 'lit') {
      shape.minWidth += litUnits(item.cps);
    } else if (item.kind === 'alt') {
      // each alternative costs one O(body) scan, so it counts as one atom
      shape.atoms += item.alts.length;
      shape.minWidth += Math.min(...item.alts.map(litUnits));
    } else if (item.kind === 'rep') {
      // each iteration is one literal pass plus n class passes
      shape.atoms += item.k * (item.n + 1);
      shape.distinct.add(item.cls.src);
      shape.variable.add(`rep:${item.cls.src}`);
    } else if (item.kind === 'atom') {
      shape.atoms += 1;
      shape.minWidth += item.lo;
      shape.distinct.add(item.src);
      if (item.lo !== item.hi) shape.variable.add(item.src);
    } else {
      walkShape(item.items, shape); // atoms count; optional width does not
      shape.minWidth -= optionalMinWidth(item.items);
    }
  }
}

function optionalMinWidth(items: KitItem[]): number {
  let w = 0;
  for (const item of items) {
    if (item.kind === 'lit') w += litUnits(item.cps);
    else if (item.kind === 'alt') w += Math.min(...item.alts.map(litUnits));
    else if (item.kind === 'atom') w += item.lo;
  }
  return w;
}

/** Build-time budgets and the can-never-match check; shared by build and compile (F1b, B1, F2). */
function assertKitShape(items: KitItem[]): void {
  const shape: KitShape = { atoms: 0, minWidth: 0, variable: new Set(), distinct: new Set() };
  walkShape(items, shape);
  if (shape.atoms > AGENT_SEND_KIT_MAX_ATOMS) {
    throw new Error(
      `body_template expands to more than ${AGENT_SEND_KIT_MAX_ATOMS} placeholder rule atoms.`,
    );
  }
  if (shape.variable.size > AGENT_SEND_KIT_MAX_VARIABLE_SOURCES) {
    throw new Error(
      `placeholder rules use more than ${AGENT_SEND_KIT_MAX_VARIABLE_SOURCES} distinct variable-width atoms.`,
    );
  }
  if (shape.distinct.size > AGENT_SEND_KIT_MAX_DISTINCT_SOURCES) {
    throw new Error(
      `placeholder rules use more than ${AGENT_SEND_KIT_MAX_DISTINCT_SOURCES} distinct atoms.`,
    );
  }
  if (shape.minWidth > AGENT_SEND_KIT_MAX_BODY_CHARS) {
    throw new Error(
      `body_template needs at least ${AGENT_SEND_KIT_MAX_BODY_CHARS + 1} characters, so no body can match it.`,
    );
  }
}

/** Start positions where `lit` occurs in `cps` (KMP, O(n + len)). */
function literalOccurrences(cps: Int32Array, lit: number[]): Uint8Array {
  const n = cps.length;
  const m = lit.length;
  const hit = new Uint8Array(n + 1);
  const fail = new Int32Array(m);
  for (let i = 1, k = 0; i < m; i++) {
    while (k > 0 && lit[i] !== lit[k]) k = fail[k - 1];
    if (lit[i] === lit[k]) k++;
    fail[i] = k;
  }
  for (let i = 0, k = 0; i < n; i++) {
    while (k > 0 && cps[i] !== lit[k]) k = fail[k - 1];
    if (cps[i] === lit[k]) k++;
    if (k === m) {
      hit[i - m + 1] = 1;
      k = fail[k - 1];
    }
  }
  return hit;
}

export type AgentSendKitBodyMatcher = (body: string) => boolean;

const MATCHER_CACHE_MAX = 100;
const matcherCache = new Map<string, AgentSendKitBodyMatcher | Error>();

/** Test hook: current number of cached matchers. */
export function matcherCacheSize(): number {
  return matcherCache.size;
}

/** Compile once per distinct definition (bounded LRU); throws like the uncached compile. */
export function compileAgentSendKitBody(
  definition: AgentSendKitDefinition,
): AgentSendKitBodyMatcher {
  // Hash the key so a large rule map is not retained as a cache key (B2).
  const key = sha256Hex(
    JSON.stringify([
      definition.bodyTemplate,
      definition.placeholderRules,
      definition.optionalLines,
    ]),
  );
  const hit = matcherCache.get(key);
  if (hit) {
    matcherCache.delete(key);
    matcherCache.set(key, hit);
    if (hit instanceof Error) throw hit;
    return hit;
  }
  let built: AgentSendKitBodyMatcher | Error;
  try {
    built = buildAgentSendKitMatcher(definition);
  } catch (err) {
    built = err as Error; // a refused kit is cached too, so repeats cost one lookup
  }
  matcherCache.set(key, built);
  if (matcherCache.size > MATCHER_CACHE_MAX) {
    matcherCache.delete(matcherCache.keys().next().value as string);
  }
  if (built instanceof Error) throw built;
  return built;
}

function buildAgentSendKitMatcher(definition: AgentSendKitDefinition): AgentSendKitBodyMatcher {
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
  if (definition.optionalLines.length > AGENT_SEND_KIT_MAX_OPTIONAL_LINES) {
    throw new Error(`optional_lines may hold at most ${AGENT_SEND_KIT_MAX_OPTIONAL_LINES} lines.`);
  }
  const optional = new Set(definition.optionalLines);
  const tests = new Map<string, RegExp>();
  const items: KitItem[] = [];
  for (let line = 0; line < lines.length; ) {
    if (optional.has(line)) {
      const inner: KitItem[] = [];
      pushItems(inner, templateItems(lines[line], definition.placeholderRules, tests));
      pushItems(inner, litItem('\n\n'));
      items.push({ kind: 'opt', items: inner });
      line += 2;
      continue;
    }
    pushItems(items, templateItems(lines[line], definition.placeholderRules, tests));
    if (line < lines.length - 1) pushItems(items, litItem('\n'));
    line += 1;
  }
  assertKitShape(items);
  return (body) => {
    if (body.length > AGENT_SEND_KIT_MAX_BODY_CHARS) return false;
    const cps = Int32Array.from(Array.from(body, (c) => c.codePointAt(0) as number));
    const n = cps.length;
    // EO-ABUSE-1-B1: map each body code point to a dense index once; each
    // distinct atom source then owns one Uint8Array(distinct code points) of
    // verdicts (0 unknown, 1 no, 2 yes), so memory is sources x distinct, not
    // sources x n, and each (source, code point) is tested at most once.
    const dense = new Int32Array(n);
    const reps: number[] = [];
    const seen = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      let d = seen.get(cps[i]);
      if (d === undefined) {
        d = reps.length;
        seen.set(cps[i], d);
        reps.push(cps[i]);
      }
      dense[i] = d;
    }
    const texts: string[] = [];
    const repText = (d: number): string => (texts[d] ??= String.fromCodePoint(reps[d]));
    const tables = new Map<string, Uint8Array>();
    const tester = (item: Extract<KitItem, { kind: 'atom' }>): ((pos: number) => boolean) => {
      let table = tables.get(item.src);
      if (!table) tables.set(item.src, (table = new Uint8Array(reps.length)));
      const verdicts = table;
      return (pos) => {
        const d = dense[pos];
        let v = verdicts[d];
        if (v === 0) verdicts[d] = v = item.test.test(repText(d)) ? 2 : 1;
        return v === 2;
      };
    };
    // Bitmap of positions reachable after the items consumed so far.
    const run = (list: KitItem[], start: Uint8Array): Uint8Array => {
      let set = start;
      for (const item of list) {
        let count = 0;
        for (let i = 0; i <= n; i++) count += set[i];
        if (count === 0) return set;
        const next = new Uint8Array(n + 1);
        if (item.kind === 'lit') {
          const len = item.cps.length;
          const lit = item.cps;
          if (count * len > n + len) {
            const hit = literalOccurrences(cps, lit);
            for (let s = 0; s + len <= n; s++) if (set[s] === 1 && hit[s] === 1) next[s + len] = 1;
          } else {
            for (let s = 0; s + len <= n; s++) {
              if (set[s] !== 1) continue;
              let k = 0;
              while (k < len && cps[s + k] === lit[k]) k++;
              if (k === len) next[s + len] = 1;
            }
          }
        } else if (item.kind === 'alt') {
          // exact set membership: one linear KMP scan per alternative
          for (const lit of item.alts) {
            const len = lit.length;
            if (len > n) continue;
            const hit = literalOccurrences(cps, lit);
            for (let s = 0; s + len <= n; s++) if (set[s] === 1 && hit[s] === 1) next[s + len] = 1;
          }
        } else if (item.kind === 'rep') {
          // 0..k iterations of (literal, then n class chars); the literal is not
          // in the class, so the position set stays exact and the cost is
          // k x (n + 1) linear passes, with no backtracking.
          const ok = tester(item.cls);
          const acc = Uint8Array.from(set);
          let cur = set;
          for (let r = 0; r < item.k; r++) {
            let step = new Uint8Array(n + 1);
            for (let s = 0; s < n; s++) if (cur[s] === 1 && cps[s] === item.lit) step[s + 1] = 1;
            for (let j = 0; j < item.n; j++) {
              const after = new Uint8Array(n + 1);
              for (let s = 0; s < n; s++) if (step[s] === 1 && ok(s)) after[s + 1] = 1;
              step = after;
            }
            for (let i = 0; i <= n; i++) acc[i] |= step[i];
            cur = step;
          }
          for (let i = 0; i <= n; i++) next[i] = acc[i];
        } else if (item.kind === 'opt') {
          const taken = run(item.items, set);
          for (let i = 0; i <= n; i++) next[i] = set[i] | taken[i];
        } else if (item.lo === 1 && item.hi === 1) {
          const ok = tester(item);
          for (let s = 0; s < n; s++) if (set[s] === 1 && ok(s)) next[s + 1] = 1;
        } else {
          // p is reachable when some start s in [p-hi, p-lo] is in the set and
          // every char in s..p-1 matches: prefix counts of starts within the
          // current clean (all-matching) stretch, one forward pass.
          const ok = tester(item);
          const pre = new Int32Array(n + 2); // pre[i] = starts in [0, i)
          for (let i = 0; i <= n; i++) pre[i + 1] = pre[i] + set[i];
          let clean = 0; // chars clean..p-1 all match
          const { lo, hi } = item;
          for (let p = 0; p <= n; p++) {
            const from = p - hi > clean ? p - hi : clean;
            const to = p - lo;
            if (to >= from && pre[to + 1] - pre[from] > 0) next[p] = 1;
            if (p < n && !ok(p)) clean = p + 1;
          }
        }
        set = next;
      }
      return set;
    };
    const first = new Uint8Array(n + 1);
    first[0] = 1;
    return run(items, first)[n] === 1;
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
