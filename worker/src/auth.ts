import { createRemoteJWKSet, jwtVerify } from "jose";
import { newId, sha256Hex } from "@stats/core";
import type { Sql } from "@stats/db";
import type { Env } from "./env.js";

export interface Principal {
  userId: string | null; // null for API keys
  email: string | null;
  workspaceId: string;
  role: "owner" | "admin" | "viewer";
  via: "firebase" | "api_key" | "dev";
}

const GOOGLE_JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"));

export class AuthError extends Error {
  constructor(
    message: string,
    public status = 401,
  ) {
    super(message);
  }
}

/** Verifies a Firebase ID token (signed by Google, issued for our Firebase project). */
export async function verifyFirebaseToken(token: string, projectId: string): Promise<{ uid: string; email: string | null; name: string | null; emailVerified: boolean }> {
  const { payload } = await jwtVerify(token, GOOGLE_JWKS, {
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    algorithms: ["RS256"],
  });
  if (!payload.sub) throw new AuthError("token has no subject");
  return {
    uid: payload.sub,
    email: typeof payload.email === "string" ? payload.email.toLowerCase() : null,
    name: typeof payload.name === "string" ? payload.name : null,
    emailVerified: payload.email_verified === true,
  };
}

function allowedEmails(env: Env): string[] {
  return (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Finds or creates the Stats user for a signed-in Firebase account.
 * Stats is personal: the very first account creates the workspace; after that only
 * existing users and emails in ALLOWED_EMAILS can get in.
 */
export async function userFor(sql: Sql, env: Env, who: { uid: string; email: string | null; name: string | null; emailVerified: boolean }): Promise<Principal> {
  const [existing] = await sql.query<{ id: string; workspace_id: string; role: Principal["role"] }>(
    `select u.id, m.workspace_id, m.role from users u join members m on m.user_id = u.id where u.firebase_uid = $1 order by m.role = 'owner' desc limit 1`,
    [who.uid],
  );
  if (existing) return { userId: existing.id, email: who.email, workspaceId: existing.workspace_id, role: existing.role, via: "firebase" };

  const [{ n }] = (await sql.query<{ n: number }>(`select count(*)::int as n from users`)) as [{ n: number }];
  const allowed = allowedEmails(env);
  const first = n === 0;
  if (!first && !(who.email && who.emailVerified && allowed.includes(who.email))) {
    throw new AuthError("This Stats installation is private. Ask its owner to add your email to ALLOWED_EMAILS.", 403);
  }
  if (first && allowed.length > 0 && !(who.email && allowed.includes(who.email))) {
    throw new AuthError("Your email is not in ALLOWED_EMAILS.", 403);
  }
  return sql.tx(async (q) => {
    const userId = newId();
    await q.query(`insert into users (id, firebase_uid, email, name) values ($1, $2, $3, $4)`, [userId, who.uid, who.email, who.name]);
    let workspaceId: string;
    let role: Principal["role"] = "owner";
    const [ws] = await q.query<{ id: string }>(`select id from workspaces order by created_at limit 1`);
    if (ws && !first) {
      workspaceId = ws.id;
      role = "admin";
    } else {
      workspaceId = newId();
      await q.query(`insert into workspaces (id, name) values ($1, $2)`, [workspaceId, "My projects"]);
    }
    await q.query(`insert into members (workspace_id, user_id, role) values ($1, $2, $3)`, [workspaceId, userId, role]);
    return { userId, email: who.email, workspaceId, role, via: "firebase" as const };
  });
}

export async function principalFromApiKey(sql: Sql, key: string): Promise<Principal> {
  const hash = await sha256Hex(key);
  const [row] = await sql.query<{ id: string; workspace_id: string }>(
    `update api_keys set last_used_at = now() where key_hash = $1 and revoked_at is null returning id, workspace_id`,
    [hash],
  );
  if (!row) throw new AuthError("invalid API key");
  return { userId: null, email: null, workspaceId: row.workspace_id, role: "admin", via: "api_key" };
}

/** Resolves who is calling: API key, Firebase token, or (local development only) x-dev-user. */
export async function authenticate(sql: Sql, env: Env, request: Request, url: URL): Promise<Principal> {
  const header = request.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : (url.searchParams.get("token") ?? "");
  if (bearer.startsWith("sk_")) return principalFromApiKey(sql, bearer);

  if (env.DEV_AUTH === "1" && env.ENVIRONMENT !== "production") {
    const dev = request.headers.get("x-dev-user") ?? url.searchParams.get("dev_user");
    if (dev) return { ...(await userFor(sql, env, { uid: `dev:${dev}`, email: dev, name: dev, emailVerified: true })), via: "dev" };
  }
  if (!bearer) throw new AuthError("sign in required");
  if (!env.FIREBASE_PROJECT_ID) throw new AuthError("FIREBASE_PROJECT_ID is not configured", 500);
  let who;
  try {
    who = await verifyFirebaseToken(bearer, env.FIREBASE_PROJECT_ID);
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new AuthError("invalid or expired sign-in");
  }
  return userFor(sql, env, who);
}
