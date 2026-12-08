// Sign-in: Google through Firebase Authentication. In local development, VITE_DEV_USER
// skips Firebase (the Worker accepts the x-dev-user header when DEV_AUTH=1).

import { initializeApp, type FirebaseApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, onIdTokenChanged, signInWithPopup, signOut as fbSignOut, type Auth, type User } from "firebase/auth";

const DEV_USER = import.meta.env.VITE_DEV_USER as string | undefined;
const config = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
};

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
function firebase(): Auth | null {
  if (DEV_USER || !config.apiKey) return null;
  app ??= initializeApp(config);
  auth ??= getAuth(app);
  return auth;
}

export type Session = { email: string | null; name: string | null; photo: string | null } | null;

export const devMode = !!DEV_USER;
export const configured = devMode || !!config.apiKey;

export function watchSession(cb: (s: Session) => void): () => void {
  if (DEV_USER) {
    cb({ email: DEV_USER, name: DEV_USER, photo: null });
    return () => {};
  }
  const a = firebase();
  if (!a) {
    cb(null);
    return () => {};
  }
  return onIdTokenChanged(a, (u: User | null) => cb(u ? { email: u.email, name: u.displayName, photo: u.photoURL } : null));
}

export async function signIn(): Promise<void> {
  const a = firebase();
  if (!a) return;
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  await signInWithPopup(a, provider);
}

export async function signOut(): Promise<void> {
  const a = firebase();
  if (a) await fbSignOut(a);
}

/** Headers that prove who is calling. */
export async function authHeaders(): Promise<Record<string, string>> {
  if (DEV_USER) return { "x-dev-user": DEV_USER };
  const u = firebase()?.currentUser;
  if (!u) return {};
  return { authorization: `Bearer ${await u.getIdToken()}` };
}

/** For the realtime WebSocket, which can't send headers. */
export async function tokenQuery(): Promise<string> {
  if (DEV_USER) return `dev_user=${encodeURIComponent(DEV_USER)}`;
  const u = firebase()?.currentUser;
  return u ? `token=${encodeURIComponent(await u.getIdToken())}` : "";
}
