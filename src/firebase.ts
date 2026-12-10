import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  getRedirectResult,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../firebase-applet-config.json';

// Firestore is deliberately NOT initialised here: it is the largest dependency in the
// bundle and is only needed after sign-in, so it lives in utils/firestoreVault.ts,
// which App loads on demand through utils/cloudVault.ts.
export const firebaseApp = initializeApp(firebaseConfig);
const app = firebaseApp;
export const auth = getAuth(app);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account',
});

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}


export async function signInWithGooglePopup(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signInWithGoogleRedirect(): Promise<void> {
  await signInWithRedirect(auth, googleProvider);
}

export async function completeGoogleRedirectSignIn(): Promise<User | null> {
  const result = await getRedirectResult(auth);
  return result?.user ?? null;
}

export function formatFirebaseAuthError(error: unknown, currentHost?: string): string {
  const raw = error instanceof Error ? error.message : String(error || '');
  const code = (error as { code?: string })?.code || '';
  const hostNote = currentHost ? ` (${currentHost})` : '';

  if (code === 'auth/unauthorized-domain' || raw.includes('unauthorized-domain')) {
    return `This domain${hostNote} is not yet allowlisted in Firebase Authentication → Settings → Authorized domains. Add "${currentHost || 'your deployed domain'}" there, then retry.`;
  }
  if (
    code === 'auth/popup-blocked' ||
    code === 'auth/operation-not-supported-in-this-environment'
  ) {
    return 'Mobile browser blocked the Google popup. Tap "Try redirect sign-in" below, or open this link directly in Safari or Chrome (not an in-app browser).';
  }
  if (raw.toLowerCase().includes('requested action is invalid')) {
    return `Firebase rejected the sign-in callback${hostNote}. Open the Shared/Deployed link directly in Chrome or Safari (outside in-app browsers/PWA icons), and verify "${currentHost || 'this domain'}" is added to Firebase Authorized domains.`;
  }
  if (code === 'auth/network-request-failed') {
    return 'Network error while contacting Google Sign-In. Check mobile connectivity and retry.';
  }
  return raw || 'Google Sign-In failed.';
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export async function getAuthHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) return extra;
  try {
    const token = await user.getIdToken();
    return {
      ...extra,
      Authorization: `Bearer ${token}`,
    };
  } catch {
    return extra;
  }
}
