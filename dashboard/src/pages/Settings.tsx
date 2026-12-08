import { useState } from "react";
import { api, fmt, useApi } from "../api";
import { Link, navigate } from "../router";
import { Card, CodeBlock, Copy, Empty, ErrorNote, Loading, Pill } from "../ui";
import type { Me } from "../App";

type P = Me["projects"][number];

export function Settings(props: { project: P; me: Me; onChange: () => void }) {
  const { project } = props;
  return (
    <div className="page narrow">
      <header className="page-head">
        <h1>
          <Link to={`/p/${project.id}`} className="muted">
            {project.name}
          </Link>{" "}
          / Settings
        </h1>
      </header>
      <General project={project} onChange={props.onChange} />
      <Properties project={project} onChange={props.onChange} />
      <Connections project={project} />
      <Monitors project={project} />
      <Alerts project={project} />
      <Danger project={project} onChange={props.onChange} />
    </div>
  );
}

function useAction() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, run };
}

function General(props: { project: P; onChange: () => void }) {
  const p = props.project;
  const [name, setName] = useState(p.name);
  const [tz, setTz] = useState(p.timezone);
  const a = useAction();
  const zones = (Intl as any).supportedValuesOf?.("timeZone") as string[] | undefined;
  const shareUrl = p.public_token ? `${location.origin}/share/${p.public_token}` : null;
  return (
    <Card title="Project">
      <div className="form-row">
        <label>
          Name
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Time zone (where days start)
          <select className="select" value={tz} onChange={(e) => setTz(e.target.value)}>
            {(zones ?? [tz]).map((z) => (
              <option key={z}>{z}</option>
            ))}
          </select>
        </label>
        <button className="btn primary" disabled={a.busy} onClick={() => a.run(async () => (await api(`/projects/${p.id}`, { method: "PATCH", body: { name, timezone: tz } }), props.onChange()))}>
          Save
        </button>
      </div>
      <div className="form-row">
        <span>
          Public dashboard: {shareUrl ? <a href={shareUrl}>{shareUrl}</a> : <span className="muted">off</span>}{" "}
          <span className="muted small">(visitors, pages and sources only; never revenue)</span>
        </span>
        {shareUrl && <Copy text={shareUrl} />}
        <button className="btn small" onClick={() => a.run(async () => (await api(`/projects/${p.id}`, { method: "PATCH", body: { public: !shareUrl } }), props.onChange()))}>
          {shareUrl ? "Turn off" : "Turn on"}
        </button>
      </div>
      <ErrorNote error={a.error} />
    </Card>
  );
}

// ───────────── websites and apps ─────────────

function Properties(props: { project: P; onChange: () => void }) {
  const [kind, setKind] = useState("web");
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("");
  const [appId, setAppId] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const a = useAction();
  return (
    <Card title="Websites and apps">
      {props.project.properties.length === 0 && <Empty>Add the website or app you want to measure.</Empty>}
      {props.project.properties.map((pr) => (
        <div key={pr.id} className="prop">
          <div className="prop-head">
            <div>
              <strong>{pr.name}</strong> <Pill>{pr.kind}</Pill>
              <div className="muted small">{pr.kind === "web" ? (pr.domains.join(", ") || "any domain") : (pr.bundle_id ?? "")}</div>
            </div>
            <div className="head-actions">
              <button className="btn small" onClick={() => setOpen(open === pr.id ? null : pr.id)}>
                {open === pr.id ? "Hide" : "Install"}
              </button>
              <button
                className="link muted"
                onClick={() => confirm(`Remove ${pr.name}? Its collected data stays.`) && a.run(async () => (await api(`/properties/${pr.id}`, { method: "DELETE" }), props.onChange()))}
              >
                remove
              </button>
            </div>
          </div>
          {open === pr.id && <Install propertyId={pr.id} />}
        </div>
      ))}
      <div className="form-row">
        <select className="select" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="web">Website</option>
          <option value="ios">iOS app</option>
          <option value="macos">macOS app</option>
          <option value="android">Android app</option>
        </select>
        <input className="input" placeholder={kind === "web" ? "Name (e.g. ilovebookworm.com)" : "Name (e.g. BookWorm iOS)"} value={name} onChange={(e) => setName(e.target.value)} />
        {kind === "web" ? (
          <input className="input" placeholder="Domain" value={domain} onChange={(e) => setDomain(e.target.value)} />
        ) : (
          <input className="input" placeholder="App Store id (optional, digits)" value={appId} onChange={(e) => setAppId(e.target.value)} />
        )}
        <button
          className="btn primary"
          disabled={!name || a.busy}
          onClick={() =>
            a.run(async () => {
              const r = await api(`/projects/${props.project.id}/properties`, {
                method: "POST",
                body: { kind, name, domains: domain ? [domain] : [], app_store_id: appId || undefined },
              });
              setName("");
              setDomain("");
              setAppId("");
              props.onChange();
              setOpen(r.id);
            })
          }
        >
          Add
        </button>
      </div>
      <ErrorNote error={a.error} />
    </Card>
  );
}

function Install(props: { propertyId: string }) {
  const { data, error } = useApi(`/properties/${props.propertyId}/install`);
  if (error) return <ErrorNote error={error} />;
  if (!data) return <Loading />;
  if (data.kind === "web")
    return (
      <div className="install">
        <p>Add this to the &lt;head&gt; of every page:</p>
        <CodeBlock code={data.html} />
        <ul className="muted small">
          {data.notes.map((n: string) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
    );
  return (
    <div className="install">
      {data.swift ? (
        <>
          <p>Add the Swift package (sdk-swift in the Stats repository), then:</p>
          <CodeBlock code={data.swift} />
        </>
      ) : (
        <p>
          Send batches to <code>{data.endpoint}</code> with key <code>{data.site_key}</code>.
        </p>
      )}
    </div>
  );
}

// ───────────── payment connections ─────────────

const PROVIDERS = {
  stripe: {
    label: "Stripe",
    help: "In Stripe → Developers → Webhooks, add an endpoint (the URL appears after you connect) for: checkout.session.completed, invoice.paid, charge.refunded, charge.dispute.created, customer.subscription.created/updated/deleted. Paste its signing secret here. A restricted key with read access is optional and enables history import and fees.",
    fields: [
      { key: "webhook_secret", label: "Webhook signing secret (whsec_…)" },
      { key: "api_key", label: "Restricted API key, read-only (rk_…, optional)" },
    ],
  },
  revenuecat: {
    label: "RevenueCat",
    help: "Connect, then in RevenueCat → Integrations → Webhooks paste the URL and the Authorization header shown. In the app, call Purchases.shared.attribution.setAttributes(Stats.revenueCatAttributes).",
    fields: [
      { key: "api_key", label: "Secret API key v2 (optional)" },
      { key: "project_id", label: "RevenueCat project id (optional)" },
    ],
  },
  appstore: {
    label: "App Store Connect",
    help: "Users and Access → Integrations → App Store Connect API → generate a key with the Sales/Finance role (or Admin). Downloads and proceeds arrive daily; campaign downloads (the ct= on App Store links) start about 48 hours after connecting.",
    fields: [
      { key: "issuer_id", label: "Issuer ID" },
      { key: "key_id", label: "Key ID" },
      { key: "private_key", label: "Private key (.p8 contents)", multiline: true },
      { key: "vendor_number", label: "Vendor number (Payments and Financial Reports)" },
    ],
  },
} as const;

function Connections(props: { project: P }) {
  const list = useApi<any[]>(`/projects/${props.project.id}/connections`);
  const [adding, setAdding] = useState<keyof typeof PROVIDERS | null>(null);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<any>(null);
  const a = useAction();
  const [backfill, setBackfill] = useState<Record<string, string>>({});

  const runBackfill = async (id: string) => {
    let cursor: string | null = null;
    let total = 0;
    for (let i = 0; i < 200; i++) {
      setBackfill((b) => ({ ...b, [id]: `Importing… ${total} payments` }));
      const r: any = await api(`/connections/${id}/backfill`, { method: "POST", body: { cursor, days: 730 } });
      total += r.imported;
      if (r.done) {
        setBackfill((b) => ({ ...b, [id]: r.note ?? `Imported ${total} new payments` }));
        break;
      }
      cursor = r.cursor;
    }
    list.reload();
  };

  return (
    <Card title="Revenue sources">
      {list.data?.length === 0 && !adding && <Empty>Connect Stripe, RevenueCat or App Store Connect to see which traffic pays.</Empty>}
      {list.data?.map((c) => (
        <div key={c.id} className="prop">
          <div className="prop-head">
            <div>
              <strong>{PROVIDERS[c.provider as keyof typeof PROVIDERS]?.label ?? c.provider}</strong>{" "}
              {c.status === "active" ? <Pill tone="good">active</Pill> : c.status === "error" ? <Pill tone="bad">error</Pill> : <Pill>{c.status}</Pill>}
              <div className="muted small">
                {c.payments} payments · {c.last_sync_at ? `last data ${fmt.ago(c.last_sync_at)}` : "nothing received yet"}
                {c.last_error && <span className="bad"> · {c.last_error}</span>}
              </div>
              {c.webhook_url && (
                <div className="small">
                  Webhook URL: <code>{c.webhook_url}</code> <Copy text={c.webhook_url} />
                </div>
              )}
              {backfill[c.id] && <div className="small">{backfill[c.id]}</div>}
            </div>
            <div className="head-actions">
              {c.provider !== "revenuecat" && (
                <button className="btn small" onClick={() => a.run(() => runBackfill(c.id))}>
                  {c.provider === "appstore" ? "Sync now" : "Import history"}
                </button>
              )}
              <button className="link muted" onClick={() => confirm("Disconnect? Payments already recorded stay.") && a.run(async () => (await api(`/connections/${c.id}`, { method: "DELETE" }), list.reload()))}>
                disconnect
              </button>
            </div>
          </div>
        </div>
      ))}
      {created && (
        <div className="notice">
          <strong>Connected.</strong> Webhook URL: <code>{created.webhook_url}</code> <Copy text={created.webhook_url ?? ""} />
          {created.authorization_header && (
            <div>
              Authorization header for RevenueCat: <code>{created.authorization_header}</code> <Copy text={created.authorization_header} />
              <div className="muted small">Shown once. Paste it into RevenueCat's webhook settings now.</div>
            </div>
          )}
        </div>
      )}
      {adding ? (
        <div className="connect-form">
          <p className="muted small">{PROVIDERS[adding].help}</p>
          {PROVIDERS[adding].fields.map((f) => (
            <label key={f.key} className="block">
              {f.label}
              {"multiline" in f ? (
                <textarea className="input" rows={4} value={secrets[f.key] ?? ""} onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })} />
              ) : (
                <input className="input" value={secrets[f.key] ?? ""} autoComplete="off" onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value.trim() })} />
              )}
            </label>
          ))}
          <div className="form-row">
            <button
              className="btn primary"
              disabled={a.busy}
              onClick={() =>
                a.run(async () => {
                  const clean = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v));
                  setCreated(await api(`/projects/${props.project.id}/connections`, { method: "POST", body: { provider: adding, secrets: clean } }));
                  setAdding(null);
                  setSecrets({});
                  list.reload();
                })
              }
            >
              {a.busy ? "Checking…" : "Connect"}
            </button>
            <button className="btn" onClick={() => setAdding(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="form-row">
          {(Object.keys(PROVIDERS) as (keyof typeof PROVIDERS)[]).map((k) => (
            <button key={k} className="btn" onClick={() => (setCreated(null), setAdding(k))}>
              + {PROVIDERS[k].label}
            </button>
          ))}
        </div>
      )}
      <ErrorNote error={a.error} />
    </Card>
  );
}

// ───────────── uptime ─────────────

function Monitors(props: { project: P }) {
  const list = useApi<any[]>(`/projects/${props.project.id}/monitors`);
  const [url, setUrl] = useState("");
  const [keyword, setKeyword] = useState("");
  const a = useAction();
  return (
    <Card title="Uptime monitors">
      {list.data?.map((m) => (
        <div key={m.id} className="prop-head">
          <div>
            <strong>{m.name}</strong> {m.paused ? <Pill>paused</Pill> : m.live?.down ? <Pill tone="bad">down</Pill> : <Pill tone="good">up</Pill>}
            <div className="muted small">
              {m.url} · every {m.interval_min} min{m.keyword ? ` · expects “${m.keyword}”` : ""}
              {m.live?.last_ms != null && ` · ${m.live.last_ms} ms`}
            </div>
          </div>
          <div className="head-actions">
            <button className="btn small" onClick={() => a.run(async () => (await api(`/monitors/${m.id}`, { method: "PATCH", body: { paused: !m.paused } }), list.reload()))}>
              {m.paused ? "Resume" : "Pause"}
            </button>
            <button className="link muted" onClick={() => a.run(async () => (await api(`/monitors/${m.id}`, { method: "DELETE" }), list.reload()))}>
              remove
            </button>
          </div>
        </div>
      ))}
      <div className="form-row">
        <input className="input" placeholder="https://ilovebookworm.com" value={url} onChange={(e) => setUrl(e.target.value)} />
        <input className="input" placeholder="Text the page must contain (optional)" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
        <button
          className="btn primary"
          disabled={!url || a.busy}
          onClick={() =>
            a.run(async () => {
              await api(`/projects/${props.project.id}/monitors`, { method: "POST", body: { url, keyword: keyword || undefined } });
              setUrl("");
              setKeyword("");
              list.reload();
            })
          }
        >
          Add
        </button>
      </div>
      <ErrorNote error={a.error} />
    </Card>
  );
}

// ───────────── alerts ─────────────

const RULES = [
  { kind: "payment", label: "Every payment", hint: "with where the customer came from" },
  { kind: "monitor", label: "Site down / back up", hint: "after 2 failed checks" },
  { kind: "new_error", label: "New kind of error", hint: "first time an error appears" },
  { kind: "spike", label: "Traffic spike", hint: "3× the usual visitors in an hour" },
  { kind: "daily_digest", label: "Daily summary", hint: "every morning (UTC)" },
  { kind: "usage", label: "Free-tier warnings", hint: "database or request limits close to full" },
];

function Alerts(props: { project: P }) {
  const { data, reload } = useApi(`/projects/${props.project.id}/alerts`);
  const [kind, setKind] = useState("telegram");
  const [target, setTarget] = useState("");
  const [test, setTest] = useState<Record<string, string>>({});
  const a = useAction();
  if (!data) return <Card title="Alerts"><Loading /></Card>;
  const ruleFor = (k: string) => data.rules.find((r: any) => r.kind === k);
  const allChannels = data.channels.map((c: any) => c.id);

  return (
    <Card title="Alerts">
      <div className="side-label">Send to</div>
      {data.channels.length === 0 && <p className="muted small">Add where alerts should go: a Telegram bot, or a Discord or Slack webhook.</p>}
      {data.channels.map((c: any) => (
        <div key={c.id} className="prop-head">
          <span>
            <strong>{c.name}</strong> <Pill>{c.kind}</Pill> {test[c.id] && <span className="small">{test[c.id]}</span>}
          </span>
          <div className="head-actions">
            <button
              className="btn small"
              onClick={async () => {
                const r = await api(`/alert-channels/${c.id}/test`, { method: "POST" });
                setTest({ ...test, [c.id]: r.ok ? "✓ sent" : `failed: ${r.error}` });
              }}
            >
              Test
            </button>
            <button className="link muted" onClick={() => a.run(async () => (await api(`/alert-channels/${c.id}`, { method: "DELETE" }), reload()))}>
              remove
            </button>
          </div>
        </div>
      ))}
      <div className="form-row">
        <select className="select" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="telegram">Telegram</option>
          <option value="discord">Discord</option>
          <option value="slack">Slack</option>
          <option value="webhook">Webhook</option>
        </select>
        <input className="input" placeholder={kind === "telegram" ? "botToken|chatId" : "https://… webhook URL"} value={target} onChange={(e) => setTarget(e.target.value)} />
        <button
          className="btn primary"
          disabled={!target || a.busy}
          onClick={() => a.run(async () => (await api(`/projects/${props.project.id}/alert-channels`, { method: "POST", body: { kind, target } }), setTarget(""), reload()))}
        >
          Add
        </button>
      </div>
      {kind === "telegram" && <p className="muted small">Create a bot with @BotFather, send it a message, then get your chat id from api.telegram.org/bot&lt;token&gt;/getUpdates.</p>}

      <div className="side-label">Notify me about</div>
      {RULES.map((r) => {
        const rule = ruleFor(r.kind);
        const on = !!rule?.enabled;
        return (
          <label key={r.kind} className="toggle">
            <input
              type="checkbox"
              checked={on}
              disabled={data.channels.length === 0}
              onChange={() =>
                a.run(async () => {
                  if (rule) await api(`/alert-rules/${rule.id}`, { method: "PATCH", body: { enabled: !on, channel_ids: allChannels } });
                  else await api(`/projects/${props.project.id}/alert-rules`, { method: "POST", body: { kind: r.kind, channel_ids: allChannels } });
                  reload();
                })
              }
            />
            <span>
              {r.label} <span className="muted small">{r.hint}</span>
            </span>
          </label>
        );
      })}
      {data.log.length > 0 && (
        <details>
          <summary className="muted small">Recent alerts</summary>
          {data.log.map((l: any) => (
            <div key={l.id} className="small">
              <span className="muted">{fmt.date(l.sent_at)}</span> {l.ok ? "✓" : "✗"} {l.message.slice(0, 120)} {l.error && <span className="bad">{l.error}</span>}
            </div>
          ))}
        </details>
      )}
      <ErrorNote error={a.error} />
    </Card>
  );
}

function Danger(props: { project: P; onChange: () => void }) {
  const a = useAction();
  return (
    <Card title="Delete project">
      <div className="form-row">
        <span className="muted">Deletes all of this project's events, payments and settings. This can't be undone.</span>
        <button
          className="btn danger"
          onClick={() =>
            prompt(`Type the project name (${props.project.name}) to delete it`) === props.project.name &&
            a.run(async () => {
              await api(`/projects/${props.project.id}`, { method: "DELETE" });
              props.onChange();
              navigate("/");
            })
          }
        >
          Delete
        </button>
      </div>
      <ErrorNote error={a.error} />
    </Card>
  );
}
