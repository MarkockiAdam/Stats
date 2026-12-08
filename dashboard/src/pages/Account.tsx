import { useState } from "react";
import { api, fmt, useApi } from "../api";
import { navigate, useLocation } from "../router";
import { Card, CodeBlock, Copy, ErrorNote, Loading, Pill } from "../ui";
import type { Me } from "../App";

export function Account(props: { me: Me; onChange: () => void }) {
  const loc = useLocation();
  const isNew = new URLSearchParams(loc.search).get("new") === "1";
  return (
    <div className="page narrow">
      <header className="page-head">
        <h1>{isNew ? "New project" : "Account"}</h1>
      </header>
      <NewProject onChange={props.onChange} />
      {!isNew && (
        <>
          <Usage />
          <Keys ingest={props.me.ingest_url} />
        </>
      )}
    </div>
  );
}

function NewProject(props: { onChange: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <Card title="Create a project">
      <p className="muted small">A project groups a product's website and apps, so revenue from the app can be credited to the web visit that led to it.</p>
      <div className="form-row">
        <input className="input" placeholder="e.g. BookWorm" value={name} onChange={(e) => setName(e.target.value)} />
        <button
          className="btn primary"
          disabled={!name}
          onClick={async () => {
            try {
              const p = await api("/projects", { method: "POST", body: { name, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } });
              props.onChange();
              navigate(`/settings/${p.id}`);
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
        >
          Create
        </button>
      </div>
      <ErrorNote error={error} />
    </Card>
  );
}

function Usage() {
  const { data } = useApi("/usage");
  if (!data) return <Card title="Free-tier usage"><Loading /></Card>;
  const db = data.storage.bytes / data.limits.db_bytes;
  return (
    <Card title="Free-tier usage">
      <div className="meter">
        <div className="meter-head">
          <span>Database</span>
          <span>
            {(data.storage.bytes / 1024 ** 2).toFixed(1)} MB of 1 GB
          </span>
        </div>
        <div className="meter-bar">
          <span style={{ width: `${Math.min(100, db * 100)}%` }} className={db > 0.8 ? "bad" : ""} />
        </div>
      </div>
      <div className="meter">
        <div className="meter-head">
          <span>Events written today</span>
          <span>{fmt.num(data.today.events)}</span>
        </div>
      </div>
      <p className="muted small">{data.note}</p>
    </Card>
  );
}

function Keys(props: { ingest: string }) {
  const list = useApi<any[]>("/keys");
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  return (
    <Card title="API keys and MCP">
      <p className="muted small">
        Use a key as a Bearer token for <code>/api/*</code>, or connect Claude (or any MCP client) to <code>{props.ingest}/mcp</code> and ask questions like “which source brought the most revenue last month?”
      </p>
      {fresh && (
        <div className="notice">
          New key (shown once): <code>{fresh}</code> <Copy text={fresh} />
          <CodeBlock code={`claude mcp add --transport http stats ${props.ingest}/mcp --header "Authorization: Bearer ${fresh}"`} />
        </div>
      )}
      {list.data?.map((k) => (
        <div key={k.id} className="prop-head">
          <span>
            <strong>{k.name}</strong> <code>{k.prefix}…</code> {k.revoked_at ? <Pill tone="bad">revoked</Pill> : <span className="muted small">{k.last_used_at ? `used ${fmt.ago(k.last_used_at)}` : "never used"}</span>}
          </span>
          {!k.revoked_at && (
            <button className="link muted" onClick={async () => (await api(`/keys/${k.id}`, { method: "DELETE" }), list.reload())}>
              revoke
            </button>
          )}
        </div>
      ))}
      <div className="form-row">
        <input className="input" placeholder="Key name (e.g. Claude)" value={name} onChange={(e) => setName(e.target.value)} />
        <button
          className="btn primary"
          disabled={!name}
          onClick={async () => {
            const r = await api("/keys", { method: "POST", body: { name } });
            setFresh(r.key);
            setName("");
            list.reload();
          }}
        >
          Create key
        </button>
      </div>
    </Card>
  );
}
