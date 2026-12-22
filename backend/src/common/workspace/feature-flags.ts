/**
 * Feature flags for Email-Ops.
 *
 * Every flag defaults to CURRENT behavior (SUITE-IDENTITY quality bar). The
 * helpers default-read process.env (which @nestjs/config populates from .env),
 * so the same helpers work in DI services and in the non-DI MCP tool layer.
 */

type EnvGetter = (key: string) => string | undefined;

const defaultGetter: EnvGetter = (k) => process.env[k];

/**
 * Parse an env flag value as a boolean. Trims, then case-insensitive:
 *   - unset/empty      → `fallback` (the flag's documented default)
 *   - false/0/no/off   → false  (any of these, trimmed + any case, turns OFF)
 *   - true/1/yes/on    → true
 *   - anything else    → `fallback`
 * The trim is what makes this agree with the other parser the codebase has
 * (PrismaService's read of EMAIL_OPS_TENANCY_ENABLED, which trims): 'true '
 * and 'False ' must read the same in both. There is no separate falsy twin in
 * this module — a value that is not a truth word resolves to false for the
 * default-OFF flags and to the fallback for the default-ON ones.
 */
function truthy(value: string | undefined | null, fallback: boolean): boolean {
  if (value == null) return fallback;
  const s = value.trim().toLowerCase();
  if (s === '') return fallback;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return s === 'true' || s === '1' || s === 'yes' || s === 'on';
}

/**
 * Suite tenancy master switch (SUITE-IDENTITY).
 *
 * ⚠️ **DEFAULTS ON (changed 2026-08-11). Absent means SAFE.**
 *
 * When ON: workspace routes 403 without an active Membership, and the
 * membership-derived workspace drives the RLS GUC.
 *
 * When explicitly OFF: the membership gate is a NO-OP — `resolveAndAuthorize`
 * skipped the membership check entirely and `resolveWithRole` returned **OWNER
 * for every user**, so any caller was an owner of any workspace id they named.
 * (EO-TOK-4 and EO171-R2-3 closed both: a non-bootstrap workspace needs an
 * ACTIVE membership and the role is always the membership's.) It used to default OFF,
 * which meant a per-org customer install that merely FORGOT
 * `EMAIL_OPS_TENANCY_ENABLED` silently handed every user owner rights — a
 * missing variable should never be the unsafe choice.
 *
 * `main.ts` additionally refuses to boot when NODE_ENV=production and this is
 * off; that guard only fires when NODE_ENV is actually set, which is exactly the
 * other thing a hand-rolled install forgets. Hence: fail safe here too.
 *
 * The rollout this flag protected is COMPLETE — both rings set it true
 * explicitly — so flipping the default changes no deployed behavior.
 */
export function tenancyEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('EMAIL_OPS_TENANCY_ENABLED'), true);
}

/**
 * Inbound provider-webhook master switch (Phase 2, Part A).
 *
 * Default OFF == today's behavior: the POST /webhooks/postmark route exists but
 * is NEVER open — it returns 503 (Service Unavailable) so a forged or premature
 * call can do nothing, and no engagement capture happens. Flip to true (AND set
 * POSTMARK_WEBHOOK_SECRET) to make the receiver live: it then authenticates the
 * shared secret, maps Postmark records to engagement events, and advances the
 * owning message's status.
 *
 * The flag and the secret are BOTH required for the route to do anything: the
 * guard 503s when EITHER is missing. This is the brief's "NEVER open by default"
 * posture — a deploy that hasn't been deliberately turned on is inert.
 */
export function webhooksEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('EMAIL_WEBHOOKS_ENABLED'), false);
}

/**
 * Ops-Center workspace provisioning is deliberately dormant until the app ring
 * is configured with the service-JWT secret. Keeping the route mounted but
 * returning 404 while disabled makes the rollout invisible to callers.
 */
export function provisioningEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('PROVISIONING_ENABLED'), false);
}

/**
 * EO-ADOPT-ENGINE-ACCOUNT-1: whether the adopt-an-existing-engine-login door
 * (proof of control + OWNER-only approval) may be used at all.
 *
 * Default OFF == today's behavior: a fresh create still refuses an engine-held
 * login with the AUD-EO-2 409, and nothing reaches the adoption path until the
 * door is built and the seat turns the flag on.
 *
 * Parsed with the file's shared trimmed, case-insensitive `truthy` idiom
 * (fallback = false), the same as its sibling `provisioningEnabled` above.
 */
export function adoptEngineAccountEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('ADOPT_ENGINE_ACCOUNT_ENABLED'), false);
}

/**
 * Inbound watcher master switch (Wave 2 — the agent-email fabric's inbound half).
 *
 * Default OFF == today's behavior: no polling of the sovereign James mailboxes,
 * MailTriageService.classifyInbound has no caller, and agent mailboxes receiving
 * mail do nothing. Flip to true to start the per-mailbox JMAP delta poll that
 * classifies newly-arrived mail (sender-policy + SpamPort → disposition) and
 * routes agent-mailbox arrivals to the reply seam. Off by default so the watcher
 * deploys DORMANT (the dormant-seam posture) and is enabled + verified deliberately.
 */
export function inboundWatcherEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('INBOUND_WATCHER_ENABLED'), false);
}

/**
 * Whether the inbound watcher ALSO polls external (Gmail/M365) mailboxes, not
 * just sovereign James ones. Separate + default-OFF so shipping external
 * inbound automation deploys inert on a ring where the watcher is already on —
 * it starts touching real personal mail only when deliberately enabled.
 */
export function inboundWatcherExternalEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('INBOUND_WATCHER_EXTERNAL_ENABLED'), false);
}

/** Whether arriving mail at a mailbox is processed automatically at all. */
export type InboundProcessingState = 'on' | 'off';

/**
 * Resolve the automatic-processing state for ONE mailbox, from its provider,
 * the active sovereign mail engine, the mailbox's active flag, whether the
 * mailbox waits for a new sign-in (needsReconnectAt set), and the two watcher
 * switches. This is the single source of truth for the "processing" field the
 * rule surfaces return, so the UI and the agent-facing tools always tell the
 * same truth:
 *
 *   - an INACTIVE mailbox, or one that WAITS FOR A NEW SIGN-IN (the sweep
 *     skips a stamped mailbox until the sign-in is repaired), is 'off' no
 *     matter what the switches and engine say;
 *   - the master switch INBOUND_WATCHER_ENABLED is off, or the provider is one
 *     the sweep never polls (external_imap, or any unknown value), so 'off';
 *   - a sovereign (stalwart) mailbox needs the master switch AND a polling
 *     engine: the watcher polls sovereign inboxes through the engine's
 *     pollInbound, and only the James engine polls (the legacy Stalwart engine
 *     has no inbound poll), so 'on' only when the engine is 'james';
 *   - an external OAuth mailbox (gmail / microsoft) is polled by the
 *     connected-account engine, not the sovereign one, so it needs BOTH
 *     switches and is 'on' only when the external switch is on too.
 */
export function inboundProcessingForProvider(
  provider: string,
  engine: MailEngineName,
  active: boolean,
  waitingForReconnect: boolean = false,
  getEnv: EnvGetter = defaultGetter,
): InboundProcessingState {
  if (!active || waitingForReconnect) return 'off';
  if (!inboundWatcherEnabled(getEnv)) return 'off';
  if (provider === 'stalwart') return engine === 'james' ? 'on' : 'off';
  if (provider === 'gmail' || provider === 'microsoft') {
    return inboundWatcherExternalEnabled(getEnv) ? 'on' : 'off';
  }
  return 'off';
}

/**
 * The human-readable sentence a surface shows for a mailbox's processing state,
 * so the UI and the MCP tools cannot drift apart. When off it is the exact copy
 * the rules surface renders. The sentence names no reason (a mailbox can be off
 * for several: a switch, the engine, its active flag, or a waiting sign-in), so
 * it only states what is true at the moment.
 */
export function inboundProcessingNote(state: InboundProcessingState): string {
  return state === 'on'
    ? 'Rules run automatically on new mail for this mailbox.'
    : 'Rules are saved. They do not run on new mail in this mailbox at the moment.';
}

/**
 * The workspace-wide automatic-processing state, aggregated from the states of
 * the mailboxes the caller can see:
 *
 *   - 'on'      every visible mailbox processes automatically;
 *   - 'partial' some do and some do not (mixed providers/switches in view);
 *   - 'off'     none do — including a caller who can see no mailbox at all.
 *
 * Callers hand over the states of the mailboxes that RECEIVE mail (the active
 * ones): an inactive mailbox receives nothing, so it is left OUT of the count
 * rather than passed as an 'off' that would turn 'on' into 'partial'.
 *
 * Workspace-wide surfaces (the sender block/allow list) use it: their rules
 * apply to the whole workspace but only RUN where the watcher polls.
 */
export type WorkspaceProcessingState = 'on' | 'off' | 'partial';

/** Aggregate per-mailbox processing states into the workspace-wide state. */
export function aggregateInboundProcessing(
  states: InboundProcessingState[],
): WorkspaceProcessingState {
  if (states.length === 0) return 'off';
  const onCount = states.filter((s) => s === 'on').length;
  if (onCount === states.length) return 'on';
  if (onCount === 0) return 'off';
  return 'partial';
}

/**
 * The human-readable sentence a workspace-wide surface shows for the
 * workspace's processing state, so the UI and the MCP tools cannot drift
 * apart. ONE pair of sentences for every kind of saved rule (blocked,
 * trusted, or both) and every visible set of mailboxes: the state is
 * computed over the mailboxes the caller CAN SEE, so the sentence says "the
 * mailboxes you can see" and names no kind of rule. When on there is nothing
 * to warn about, so the note is empty.
 */
export function inboundWorkspaceProcessingNote(state: WorkspaceProcessingState): string {
  if (state === 'partial') {
    return 'This list is saved. It does not run at the moment for some of the mailboxes you can see.';
  }
  if (state === 'off') {
    return 'This list is saved. It does not run at the moment for the mailboxes you can see.';
  }
  return '';
}

/**
 * The global switch for autonomous (agent-initiated) external sends (Wave 7).
 *
 * DEFAULT ON == today's behavior when the variable is unset. EO-CONFIG-2: the
 * old read was `!== 'false'`, so '0', 'off', 'no', 'False' and 'false ' (a
 * trailing space) all left autonomous sends ON. This parses with the shared
 * trimmed, case-insensitive boolean parser above: any of false/0/no/off turns
 * the switch OFF; true/1/yes/on and an unset/empty value keep it ON.
 */
export function autonomousSendEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('AGENT_AUTONOMOUS_SEND_ENABLED'), true);
}

/**
 * The Twilio inbound-SMS webhook master switch (SMS_WEBHOOKS_ENABLED).
 *
 * Default OFF == today's behavior: the POST /webhooks/twilio route 503s
 * (receiver off). The receiver is open only when this is on AND
 * TWILIO_WEBHOOK_SECRET is set; both are required, like the Postmark pair.
 * (The Postmark lane has its own switch, EMAIL_WEBHOOKS_ENABLED, read by
 * `webhooksEnabled` above; these are two different providers.)
 */
export function smsWebhooksEnabled(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('SMS_WEBHOOKS_ENABLED'), false);
}

/**
 * EO-REMOVAL-DEACTIVATE-1: whether a member removal ALSO deactivates the
 * removed person's owned mailboxes in that workspace.
 *
 * Default OFF == today's behavior: the removal clears the person's Keycloak
 * refresh token but leaves their mailbox rows active, so they are still
 * polled. Flip to true (and only the seat's pre-line turns it on anywhere,
 * because it stops a person's mail sync) and a removal then writes the same
 * deactivate `deactivateOwnedMailboxes` writes: `active: false` and
 * `inboundCursor: null` on the mailboxes the person OWNS in that workspace
 * (ownerKind HUMAN and ownerKey one of the person's keys), history kept,
 * never another member's mailbox and never a SHARED one.
 *
 * Parsed with the file's shared trimmed, case-insensitive `truthy` idiom:
 * "unset/empty → `fallback`", "false/0/no/off → false", "true/1/yes/on →
 * true", "anything else → `fallback`" — here with `fallback` = false.
 */
export function removalDeactivatesMailboxes(getEnv: EnvGetter = defaultGetter): boolean {
  return truthy(getEnv('EO_REMOVAL_DEACTIVATES_MAILBOXES'), false);
}

/** The mail-engine name as a log-safe string (never a URL or credential). */
export type MailEngineName = 'james' | 'stalwart' | 'none';

/**
 * The `email_ops_controls` boot summary (EO-CONFIG-14): the boolean-only state
 * of the security + ops controls, so a boot log line says what is ON without
 * ever carrying a secret or URL value.
 *
 * Keys (booleans only, except `mailEngine`):
 *   - tenancyEnabled            EMAIL_OPS_TENANCY_ENABLED   (default ON)
 *   - audienceEnforcementOn     KEYCLOAK_ENFORCE_AUDIENCE   (default OFF)
 *   - autonomousSendOn          AGENT_AUTONOMOUS_SEND_ENABLED (default ON)
 *   - webhooksEnabled           Postmark + Twilio inbound webhooks BOTH on
 *   - brigadeFederationConfigured BRIGADE_TRUSTED_ISSUERS non-empty (true/false
 *                               only — NEVER the issuer list)
 *   - mailEngine                the sovereign engine name: james | stalwart | none
 *   - cleanerEngineConfigured   CLEANER_ENGINE_URL set
 *   - production                NODE_ENV is production
 *   - inboundWatcherOn          INBOUND_WATCHER_ENABLED   (default OFF)
 *   - inboundWatcherExternalOn  INBOUND_WATCHER_EXTERNAL_ENABLED (default OFF)
 *
 * PURE: it reads only through `getEnv` and the passed `mailEngine` string, so a
 * unit test drives it with a fake getter + engine name and asserts the shape
 * (booleans + one enum string, no URL/secret-looking value) without a live app.
 */
export interface EmailOpsControls {
  tenancyEnabled: boolean;
  audienceEnforcementOn: boolean;
  autonomousSendOn: boolean;
  webhooksEnabled: boolean;
  brigadeFederationConfigured: boolean;
  mailEngine: MailEngineName;
  cleanerEngineConfigured: boolean;
  production: boolean;
  inboundWatcherOn: boolean;
  inboundWatcherExternalOn: boolean;
}

/**
 * Build the `email_ops_controls` dict from an env getter + the resolved mail
 * engine name. The mail engine name is resolved by the CALLER (the DI layer
 * already selected the port via `selectMailEngine`), so this stays a pure
 * function of its inputs — no port injection, no engine internals.
 */
export function buildEmailOpsControls(
  getEnv: EnvGetter,
  mailEngine: MailEngineName,
): EmailOpsControls {
  return {
    tenancyEnabled: tenancyEnabled(getEnv),
    audienceEnforcementOn: truthy(getEnv('KEYCLOAK_ENFORCE_AUDIENCE'), false),
    autonomousSendOn: autonomousSendEnabled(getEnv),
    webhooksEnabled: webhooksEnabled(getEnv) && smsWebhooksEnabled(getEnv),
    brigadeFederationConfigured: (getEnv('BRIGADE_TRUSTED_ISSUERS') ?? '').trim() !== '',
    mailEngine,
    cleanerEngineConfigured: (getEnv('CLEANER_ENGINE_URL') ?? '').trim() !== '',
    production: (getEnv('NODE_ENV') ?? '').trim().toLowerCase() === 'production',
    inboundWatcherOn: inboundWatcherEnabled(getEnv),
    inboundWatcherExternalOn: inboundWatcherExternalEnabled(getEnv),
  };
}
