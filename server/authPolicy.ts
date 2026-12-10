/**
 * Decides how the server treats authentication, failing CLOSED in production.
 *
 *  - enforce:     Firebase Admin is available; every protected route and
 *                 WebSocket requires a verified Firebase ID token.
 *  - disabled:    Local development only (NODE_ENV !== 'production'), either
 *                 because Firebase Admin is not configured or AUTH_DISABLED=true.
 *  - unavailable: Production without a working Firebase Admin. Protected
 *                 routes return 503 instead of silently becoming public.
 */
export type AuthMode = 'enforce' | 'disabled' | 'unavailable';

export interface AuthPolicyInput {
  nodeEnv?: string;
  authDisabledFlag?: string;
  adminAvailable: boolean;
}

export interface AuthPolicy {
  mode: AuthMode;
  reason: string;
}

export function resolveAuthPolicy({
  nodeEnv,
  authDisabledFlag,
  adminAvailable,
}: AuthPolicyInput): AuthPolicy {
  const isProduction = (nodeEnv || '').trim().toLowerCase() === 'production';
  const wantsDisabled = (authDisabledFlag || '').trim().toLowerCase() === 'true';

  if (isProduction) {
    if (adminAvailable) {
      return {
        mode: 'enforce',
        reason: wantsDisabled
          ? 'AUTH_DISABLED is ignored in production; Firebase ID tokens are enforced.'
          : 'Firebase ID tokens are enforced.',
      };
    }
    return {
      mode: 'unavailable',
      reason:
        'Firebase Admin is not configured (missing firebase-applet-config.json projectId or FIREBASE_PROJECT_ID). Protected routes will return 503.',
    };
  }

  if (wantsDisabled) {
    return { mode: 'disabled', reason: 'AUTH_DISABLED=true (development only).' };
  }
  if (!adminAvailable) {
    return {
      mode: 'disabled',
      reason: 'Firebase Admin not configured; authentication disabled for local development only.',
    };
  }
  return { mode: 'enforce', reason: 'Firebase ID tokens are enforced.' };
}
