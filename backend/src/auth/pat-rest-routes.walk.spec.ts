import { join } from 'path';
import { requiredRestScopes } from './pat-rest-scopes';
import { walkRestRoutes } from './testing/walk-rest-routes';

/**
 * EO-PATSCOPE-1 F3. Every REST handler must be one of: @Public, @HumanSessionOnly,
 * mapped to a PAT scope in pat-rest-scopes.ts, or listed below as DELIBERATELY
 * refused to PATs (the guard answers 403 PAT_ROUTE_NOT_SCOPED). A new handler, or
 * (approval-link, webhook, provisioning-service, assistant, invite and device-credential
 * routes authenticate another way or hand out credentials) or one that loses its @HumanSessionOnly, fails here until someone decides.
 */
const WS = 'workspaces/:workspaceId';
const REFUSED_TO_PATS: string[] = [
  'POST approvals/:workspaceId/:kind/:id/preview',
  'POST approvals/:workspaceId/:kind/:id/approve',
  'POST approvals/:workspaceId/session/forget',
  `POST ${WS}/assistant/chat/stream`,
  'POST assistant/chat',
  'GET auth/keycloak',
  'GET auth/keycloak/callback',
  'GET auth/pats',
  `GET ${WS}/calendar/devices`,
  `GET ${WS}/calendar/enrollment-sessions`,
  `GET ${WS}/calendar/feed-links`,
  'GET connected-accounts/:provider/link-url',
  `GET ${WS}/external-imap/capabilities`,
  `POST ${WS}/external-imap/test`,
  'GET home-summary',
  `GET ${WS}/mailboxes/:id/connection`,
  `GET ${WS}/mailboxes/:id/config.mobileconfig`,
  `GET ${WS}/provisioning-policy`,
  `GET ${WS}/provisioning-requests`,
  'POST provisioning/workspaces',
  'GET provisioning/workspaces',
  'GET provisioning/workspaces/:workspaceId',
  'PATCH provisioning/workspaces',
  'PATCH provisioning/workspaces/:workspaceId',
  'DELETE provisioning/workspaces/:workspaceId/members/:subject',
  'POST provisioning/workspaces/:workspaceId/members',
  'POST webhooks/twilio',
  'POST webhooks/postmark',
  'GET invites/mine',
  `GET ${WS}/invites`,
  `POST ${WS}/invites`,
  `POST ${WS}/invites/:inviteId/reissue`,
  `DELETE ${WS}/invites/:id`,
];

describe('every REST handler has a PAT policy (EO-PATSCOPE-1 F3)', () => {
  const routes = walkRestRoutes(join(__dirname, '..'));
  const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

  it('walks a plausible number of handlers', () => {
    expect(routes.length).toBeGreaterThan(200);
  });

  it('none is left without a decision', () => {
    const undecided = routes
      .filter(
        (r) =>
          !r.isPublic &&
          !r.humanOnly &&
          !requiredRestScopes(r.method, r.path) &&
          !REFUSED_TO_PATS.includes(key(r)),
      )
      .map((r) => `${r.controller}.${r.handler}  ${key(r)}`);
    expect(undecided).toEqual([]);
  });

  it('the refused list has no stale entries', () => {
    const live = new Set(routes.map(key));
    expect(REFUSED_TO_PATS.filter((k) => !live.has(k))).toEqual([]);
  });
});
