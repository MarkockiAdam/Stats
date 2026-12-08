import type { ProjectRoom } from "./room.js";
import type { Scheduler } from "./scheduler.js";

export interface Env {
  ROOM: DurableObjectNamespace<ProjectRoom>;
  SCHEDULER: DurableObjectNamespace<Scheduler>;
  ASSETS: Fetcher;
  DATABASE_URL: string;
  ENCRYPTION_KEY: string;
  FIREBASE_PROJECT_ID?: string;
  /** Comma-separated emails allowed to sign in. Empty: only the first account ever created. */
  ALLOWED_EMAILS?: string;
  ENVIRONMENT?: string;
  /** "1" in local development: accept the x-dev-user header instead of a Firebase token. */
  DEV_AUTH?: string;
  FLUSH_MINUTES?: string;
  /** Base URL Apple's AdServices API is called at (overridable for tests). */
  ADSERVICES_URL?: string;
}

export function roomFor(env: Env, projectId: string) {
  return env.ROOM.get(env.ROOM.idFromName(projectId));
}

export function scheduler(env: Env) {
  return env.SCHEDULER.get(env.SCHEDULER.idFromName("scheduler"));
}
