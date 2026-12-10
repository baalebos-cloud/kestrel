import { logger } from './logger.ts';
import fs from 'fs';
import express from 'express';
import path from 'path';
import { getApp, getApps, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth, type Auth as AdminAuth } from 'firebase-admin/auth';
import { resolveAuthPolicy, type AuthPolicy } from './authPolicy.ts';
import { PROJECT_ROOT } from './runtime.ts';

export let cachedAdminAuth: AdminAuth | null | undefined;
export function getAdminAuthInstance(): AdminAuth | null {
  if (cachedAdminAuth !== undefined) return cachedAdminAuth;
  try {
    let projectId = process.env.FIREBASE_PROJECT_ID?.trim() || '';
    if (!projectId) {
      const configPath = path.resolve(PROJECT_ROOT, 'firebase-applet-config.json');
      if (fs.existsSync(configPath)) {
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projectId?: string };
        projectId = raw?.projectId?.trim() || '';
      }
    }
    if (!projectId || projectId === 'remixed-project-id') {
      cachedAdminAuth = null;
      return null;
    }
    const app = getApps().length ? getApp() : initializeAdminApp({ projectId });
    cachedAdminAuth = getAdminAuth(app);
    return cachedAdminAuth;
  } catch (err) {
    logger.error(
      { event: 'firebase_admin_init_failed', detail: err instanceof Error ? err.message : String(err) },
      'Firebase Admin initialisation failed'
    );
    cachedAdminAuth = null;
    return null;
  }
}

export let cachedAuthPolicy: AuthPolicy | undefined;
export function getAuthPolicy(): AuthPolicy {
  if (!cachedAuthPolicy) {
    cachedAuthPolicy = resolveAuthPolicy({
      nodeEnv: process.env.NODE_ENV,
      authDisabledFlag: process.env.AUTH_DISABLED,
      adminAvailable: Boolean(getAdminAuthInstance()),
    });
  }
  return cachedAuthPolicy;
}

export class AuthError extends Error {}

/** Returns the verified UID. Throws AuthError when the token is missing or invalid. */
export async function verifyBearerToken(authHeader?: string): Promise<string> {
  const adminAuth = getAdminAuthInstance();
  if (!adminAuth) {
    throw new AuthError('Authentication service is not configured.');
  }
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AuthError('Authentication required. Please sign in with Google.');
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    throw new AuthError('Missing Firebase authentication token.');
  }
  let decoded: Awaited<ReturnType<AdminAuth['verifyIdToken']>>;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch {
    throw new AuthError('Your session has expired or is invalid. Please sign in again.');
  }
  if (decoded.email && decoded.email_verified === false) {
    throw new AuthError('Verified email required to access Kestrel cloud services.');
  }
  return decoded.uid;
}

export const requireFirebaseAuth: express.RequestHandler = async (req, res, next) => {
  const policy = getAuthPolicy();
  if (policy.mode === 'disabled') {
    next();
    return;
  }
  if (policy.mode === 'unavailable') {
    res.status(503).json({ error: 'Authentication service is not configured on this server.' });
    return;
  }
  try {
    const uid = await verifyBearerToken(req.headers.authorization);
    (req as express.Request & { authUid?: string }).authUid = uid;
    next();
  } catch (err) {
    res.status(401).json({
      error: err instanceof AuthError ? err.message : 'Unauthorized request.',
    });
  }
};
