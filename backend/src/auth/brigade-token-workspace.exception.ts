import { ForbiddenException } from '@nestjs/common';

export const BRIGADE_TOKEN_MISSING_WORKSPACE_RESPONSE = {
  error: 'brigade_token_missing_workspace',
  message:
    'Brigade tokens must carry a workspace claim (workspace_id, else tenant_id). Contact your administrator.',
} as const;

/**
 * EO-BRIGADE-NOCLAIM-1: a verified Brigade-issuer token that names NO workspace
 * is refused outright. With the tenancy flag off it used to land in
 * DEFAULT_WORKSPACE_ID with no membership check; safety must not rest on a
 * flag, so the refusal happens before any user lookup, user creation or
 * workspace resolution, on every route.
 */
export class BrigadeTokenMissingWorkspaceException extends ForbiddenException {
  constructor() {
    super(BRIGADE_TOKEN_MISSING_WORKSPACE_RESPONSE);
  }
}
