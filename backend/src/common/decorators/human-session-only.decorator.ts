import { SetMetadata } from '@nestjs/common';

/** Metadata key JwtAuthGuard reads on the PAT branch. */
export const HUMAN_SESSION_ONLY_KEY = 'humanSessionOnly';

/** Stable machine-readable code on the 403 a PAT receives from such a route. */
export const PAT_HUMAN_SESSION_REQUIRED = 'PAT_HUMAN_SESSION_REQUIRED';

/**
 * Marks a route that changes who has access (membership, workspace lifecycle,
 * mailbox grants, credentials) as human-session-only: JwtAuthGuard refuses a
 * personal access token on it with 403 `PAT_HUMAN_SESSION_REQUIRED`, whatever
 * scopes the token holds. Browser/local-login JWTs are unaffected.
 */
export const HumanSessionOnly = () => SetMetadata(HUMAN_SESSION_ONLY_KEY, true);
