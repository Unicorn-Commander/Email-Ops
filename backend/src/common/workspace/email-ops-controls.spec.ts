import { buildEmailOpsControls, MailEngineName } from './feature-flags';

/**
 * EO-CONFIG-14: the `email_ops_controls` boot-summary builder is a pure
 * function of (env getter, resolved mail-engine name). It must return EXACTLY
 * the documented keys, each a boolean (mailEngine is one of three strings),
 * and it must never carry a URL or secret-looking value.
 */
describe('buildEmailOpsControls (the email_ops_controls boot summary)', () => {
  const get =
    (env: Record<string, string>) =>
    (key: string): string | undefined =>
      env[key];

  it('returns exactly the documented keys with booleans (mailEngine as one of three strings)', () => {
    const controls = buildEmailOpsControls(
      get({
        EMAIL_OPS_TENANCY_ENABLED: 'true',
        KEYCLOAK_ENFORCE_AUDIENCE: 'true',
        AGENT_AUTONOMOUS_SEND_ENABLED: 'false',
        EMAIL_WEBHOOKS_ENABLED: 'true',
        SMS_WEBHOOKS_ENABLED: 'true',
        BRIGADE_TRUSTED_ISSUERS: 'https://brigade.example.test',
        CLEANER_ENGINE_URL: 'https://cleaner.example.test',
        INBOUND_WATCHER_ENABLED: 'true',
        INBOUND_WATCHER_EXTERNAL_ENABLED: 'true',
        NODE_ENV: 'production',
      }),
      'james',
    );
    expect(Object.keys(controls).sort()).toEqual([
      'audienceEnforcementOn',
      'autonomousSendOn',
      'brigadeFederationConfigured',
      'cleanerEngineConfigured',
      'inboundWatcherExternalOn',
      'inboundWatcherOn',
      'mailEngine',
      'production',
      'tenancyEnabled',
      'webhooksEnabled',
    ]);
    expect(controls).toEqual({
      tenancyEnabled: true,
      audienceEnforcementOn: true,
      autonomousSendOn: false,
      webhooksEnabled: true,
      brigadeFederationConfigured: true,
      mailEngine: 'james',
      cleanerEngineConfigured: true,
      production: true,
      inboundWatcherOn: true,
      inboundWatcherExternalOn: true,
    });
  });

  it('reads the booleans safely: defaults OFF/ON, and webhooks needs BOTH providers', () => {
    // Unset: tenancy ON (default), audience OFF, autonomous ON, webhooks OFF,
    // federation OFF, cleaner OFF, production OFF.
    const controls = buildEmailOpsControls(get({}), 'stalwart');
    expect(controls).toEqual({
      tenancyEnabled: true,
      audienceEnforcementOn: false,
      autonomousSendOn: true,
      webhooksEnabled: false,
      brigadeFederationConfigured: false,
      mailEngine: 'stalwart',
      cleanerEngineConfigured: false,
      production: false,
      inboundWatcherOn: false,
      inboundWatcherExternalOn: false,
    });
    // Postmark on but Twilio off: the combined webhooks flag stays OFF.
    const partial = buildEmailOpsControls(
      get({ EMAIL_WEBHOOKS_ENABLED: 'true', SMS_WEBHOOKS_ENABLED: 'false' }),
      'none',
    );
    expect(partial.webhooksEnabled).toBe(false);
    expect(partial.mailEngine).toBe('none');
  });

  it('mailEngine is always one of the three strings', () => {
    const all: MailEngineName[] = ['james', 'stalwart', 'none'];
    for (const name of all) {
      expect(buildEmailOpsControls(get({}), name).mailEngine).toBe(name);
    }
  });

  it('contains no URL or secret-looking value (names + booleans only)', () => {
    const controls = buildEmailOpsControls(
      get({
        EMAIL_OPS_TENANCY_ENABLED: 'true',
        BRIGADE_TRUSTED_ISSUERS: 'https://brigade.example.test',
        CLEANER_ENGINE_URL: 'https://cleaner.example.test',
        KEYCLOAK_ENFORCE_AUDIENCE: 'true',
      }),
      'james',
    );
    // Serialize the whole dict and assert nothing URL/secret-looking leaked in.
    const serialized = JSON.stringify(controls);
    expect(serialized).not.toMatch(/https?:\/\//i);
    expect(serialized).not.toMatch(/token|secret|password|bearer|key/i);
    // Every value is a boolean or one of the three engine-name strings.
    for (const [key, value] of Object.entries(controls)) {
      if (key === 'mailEngine') {
        expect(['james', 'stalwart', 'none']).toContain(value);
      } else {
        expect(typeof value).toBe('boolean');
      }
    }
  });
});
