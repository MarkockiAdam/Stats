import { useEffect, useState } from "react";
import { configured, devMode, signIn, signOut, watchSession, type Session } from "./auth";
import { useApi } from "./api";
import { Link, useLocation } from "./router";
import { ErrorNote, Loading } from "./ui";
import { Portfolio } from "./pages/Portfolio";
import { Project } from "./pages/Project";
import { Settings } from "./pages/Settings";
import { Account } from "./pages/Account";
import { Shared } from "./pages/Shared";

export type Me = {
  user: { id: string; email: string; name: string } | null;
  role: string;
  ingest_url: string;
  projects: { id: string; name: string; timezone: string; currency: string; public_token: string | null; properties: any[] }[];
};

export function App() {
  const loc = useLocation();
  if (loc.path.startsWith("/share/")) return <Shared token={loc.path.split("/")[2] ?? ""} />;
  return <Signed />;
}

function Signed() {
  const [session, setSession] = useState<Session | undefined>(undefined);
  useEffect(() => watchSession(setSession), []);
  if (session === undefined) return <Loading />;
  if (!session) return <SignIn />;
  return <Shell session={session} />;
}

function SignIn() {
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="signin">
      <div className="signin-card">
        <div className="logo big" aria-hidden />
        <h1>Stats</h1>
        <p className="muted">Traffic, revenue and where it came from, for all your apps and sites.</p>
        {configured ? (
          <button className="btn primary wide" onClick={() => signIn().catch((e) => setError(e.message))}>
            Continue with Google
          </button>
        ) : (
          <p className="error-note">Firebase is not configured. Set VITE_FIREBASE_* (see dashboard/.env.example), or VITE_DEV_USER for local development.</p>
        )}
        <ErrorNote error={error} />
      </div>
    </main>
  );
}

function Shell(props: { session: NonNullable<Session> }) {
  const loc = useLocation();
  const me = useApi<Me>("/me");
  const parts = loc.path.split("/").filter(Boolean); // ["p", id, tab?] | ["settings", id] | ["account"]
  const projectId = parts[0] === "p" || parts[0] === "settings" ? parts[1] : undefined;

  if (me.error) {
    return (
      <main className="signin">
        <div className="signin-card">
          <h1>Can't open Stats</h1>
          <ErrorNote error={me.error} />
          {!devMode && (
            <button className="btn" onClick={() => signOut()}>
              Sign out
            </button>
          )}
        </div>
      </main>
    );
  }
  if (!me.data) return <Loading />;
  const projects = me.data.projects;
  const project = projects.find((p) => p.id === projectId);

  return (
    <div className="shell">
      <aside className="side">
        <Link to="/" className="brand">
          <span className="logo" aria-hidden /> Stats
        </Link>
        <nav>
          <Link to="/" className={loc.path === "/" ? "on" : ""}>
            All projects
          </Link>
          <div className="side-label">Projects</div>
          {projects.map((p) => (
            <Link key={p.id} to={`/p/${p.id}`} className={p.id === projectId ? "on" : ""}>
              {p.name}
            </Link>
          ))}
          <Link to="/account?new=1" className="muted add">
            + New project
          </Link>
        </nav>
        <div className="side-foot">
          <Link to="/account" className={loc.path === "/account" ? "on" : ""}>
            {props.session.email}
          </Link>
          {!devMode && (
            <button className="link" onClick={() => signOut()}>
              Sign out
            </button>
          )}
        </div>
      </aside>
      <main className="main">
        {parts.length === 0 && <Portfolio projects={projects} />}
        {parts[0] === "p" && project && <Project project={project} tab={parts[2] ?? "overview"} me={me.data} />}
        {parts[0] === "settings" && project && <Settings project={project} me={me.data} onChange={me.reload} />}
        {parts[0] === "account" && <Account me={me.data} onChange={me.reload} />}
        {(parts[0] === "p" || parts[0] === "settings") && !project && <div className="page"><h1>Project not found</h1></div>}
      </main>
    </div>
  );
}
