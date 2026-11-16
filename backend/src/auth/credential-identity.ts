import { User } from '@prisma/client';
import { PatRecord, scopeSatisfies } from './pat-scope';

/**
 * The AUTHENTICATED CREDENTIAL behind a request, as distinct from the user.
 *
 * One person can hold several credentials at once: two personal access tokens
 * (one per application), a service account's client-credentials token, and a
 * browser session. Actions an application takes on its OWN earlier work (today:
 * withdrawing a draft it staged into the agent inbox) must bind to the
 * credential that did the work, never to the user, or a second application's
 * token, or the person's reviewer token, could act on the first application's
 * draft. Nothing here is caller-supplied: every marker is set by the auth guard
 * or the JWT strategy from the verified credential.
 *
 * Identity strings (stored on the staged row, compared on withdraw):
 *   - `pat:<token row id>`   a personal access token (its DB id, never the token
 *                            value or its hash)
 *   - `client:<client id>`   a service account / client-credentials token, or a
 *                            federation actor (RFC 8693 `act.client_id`)
 *   - null                   a person's session: no application credential
 */
export type CredentialTaggedUser = User & {
  __patAuth?: PatRecord;
  __isFederationActor?: boolean;
  __federationActor?: string;
  __isFederationAuth?: boolean;
  /** The OAuth client id of a service-account token (JwtStrategy); null for a person. */
  __clientId?: string | null;
};

const SAFE_ID = /^[A-Za-z0-9._:@/-]{1,200}$/;

function clean(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return value && SAFE_ID.test(value) ? value : null;
}

/** `pat:<id>` | `client:<id>` | null (a person's session, or no usable marker). */
export function credentialIdentityOf(user: User | null | undefined): string | null {
  if (!user) return null;
  const identity = user as CredentialTaggedUser;
  const patId = clean(identity.__patAuth?.id);
  if (identity.__patAuth) return patId ? `pat:${patId}` : null;
  const clientId = clean(identity.__clientId) ?? clean(identity.__federationActor);
  return clientId ? `client:${clientId}` : null;
}

/**
 * A credential that may approve or reject in the agent inbox: a person's
 * session (every human reviewer), or a personal access token that holds the
 * reviewer scope. Such a credential never withdraws a draft; it rejects it, so
 * the decision stays attributed to a reviewer.
 */
export function isReviewerCredential(user: User | null | undefined): boolean {
  if (!user) return true;
  const identity = user as CredentialTaggedUser;
  if (identity.__patAuth) {
    return scopeSatisfies(identity.__patAuth.scopes ?? [], 'agent-inbox:approve');
  }
  // A service-account or federation token has no reviewer scope of its own.
  if (clean(identity.__clientId) || clean(identity.__federationActor)) return false;
  return true;
}
