import { useEffect, useMemo, useState } from "react";
import { api, fmt, useApi } from "../api";
import { tokenQuery } from "../auth";
import { Link, navigate, setQuery, useLocation } from "../router";
import { BarTable, Card, CHANNEL_LABEL, Empty, ErrorNote, flag, Loading, PeriodPicker, Pill, Stat, Tabs, TrafficChart } from "../ui";
import type { Me } from "../App";

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "revenue", label: "Revenue" },
  { value: "attribution", label: "Attribution" },
  { value: "funnels", label: "Funnels" },
  { value: "journeys", label: "Journeys" },
  { value: "realtime", label: "Realtime" },
  { value: "errors", label: "Errors" },
  { value: "health", label: "Uptime" },
];

/** Query string for reports: period + filters from the page URL. */
function useReportQuery() {
  const loc = useLocation();
  const q = new URLSearchParams(loc.search);
  const period = q.get("period") ?? "30d";
  const out = new URLSearchParams({ period });
  const filters: [string, string][] = [];
  for (const [k, v] of q) {
    if (k.startsWith("f.")) {
      out.set(k, v);
      filters.push([k.slice(2), v]);
    }
  }
  return { qs: out.toString(), period, filters };
}

export function Project(props: { project: Me["projects"][number]; tab: string; me: Me }) {
  const { project, tab } = props;
  const { qs, period, filters } = useReportQuery();
  const base = `/projects/${project.id}`;
  return (
    <div className="page">
      <header className="page-head">
        <h1>{project.name}</h1>
        <div className="head-actions">
          {tab !== "realtime" && <PeriodPicker value={period} />}
          <Link to={`/settings/${project.id}`} className="btn">
            Settings
          </Link>
        </div>
      </header>
      <Tabs value={tab} options={TABS} onChange={(t) => navigate(`/p/${project.id}${t === "overview" ? "" : `/${t}`}${location.search}`)} />
      {filters.length > 0 && (
        <div className="filters">
          {filters.map(([k, v]) => (
            <button key={k} className="chip" onClick={() => setQuery({ [`f.${k}`]: null })} title="Remove filter">
              {k.replace("_", " ")}: <strong>{k === "channel" ? (CHANNEL_LABEL[v] ?? v) : v}</strong> ×
            </button>
          ))}
        </div>
      )}
      {project.properties.length === 0 && (
        <Empty>
          This project has no website or app yet. <Link to={`/settings/${project.id}`}>Add one in Settings</Link> to start collecting.
        </Empty>
      )}
      {tab === "overview" && <Overview base={base} qs={qs} />}
      {tab === "revenue" && <Revenue base={base} qs={qs} />}
      {tab === "attribution" && <Attribution base={base} qs={qs} />}
      {tab === "funnels" && <Funnels base={base} qs={qs} projectId={project.id} />}
      {tab === "journeys" && <Journeys base={base} qs={qs} />}
      {tab === "realtime" && <Realtime base={base} />}
      {tab === "errors" && <Errors base={base} qs={qs} />}
      {tab === "health" && <Health base={base} qs={qs} projectId={project.id} />}
    </div>
  );
}

const filterBy = (key: string, value: string | null) => value && setQuery({ [`f.${key}`]: value });

// ───────────── overview ─────────────

const BREAKDOWNS: { title: string; tabs: { value: string; label: string }[] }[] = [
  { title: "Sources", tabs: [{ value: "source", label: "Source" }, { value: "channel", label: "Channel" }, { value: "campaign", label: "Campaign" }, { value: "referrer", label: "Referrer" }] },
  { title: "Pages", tabs: [{ value: "page", label: "Pages" }, { value: "entry_page", label: "Entry" }, { value: "exit_page", label: "Exit" }, { value: "event", label: "Events" }] },
  { title: "Locations", tabs: [{ value: "country", label: "Country" }, { value: "region", label: "Region" }, { value: "city", label: "City" }, { value: "locale", label: "Language" }] },
  { title: "Devices", tabs: [{ value: "device", label: "Device" }, { value: "platform", label: "Platform" }, { value: "browser", label: "Browser" }, { value: "os", label: "OS" }, { value: "app_version", label: "App version" }] },
];

function Overview(props: { base: string; qs: string }) {
  const o = useApi(`${props.base}/overview?${props.qs}`);
  const live = useApi(`${props.base}/realtime`);
  if (o.error) return <ErrorNote error={o.error} />;
  if (!o.data) return <Loading />;
  const c = o.data.current;
  const p = o.data.previous;
  return (
    <>
      <div className="stats-row">
        <Stat label="Visitors" value={fmt.num(c.visitors)} change={fmt.change(c.visitors, p?.visitors)} />
        <Stat label="Revenue" value={fmt.money(c.revenue)} change={fmt.change(c.revenue, p?.revenue)} accent />
        <Stat label="Conversion" value={fmt.pct(c.conversion_rate, 2)} change={fmt.change(c.conversion_rate, p?.conversion_rate)} hint="Visitors who paid" />
        <Stat label="Revenue / visitor" value={fmt.money(c.revenue_per_visitor)} change={fmt.change(c.revenue_per_visitor, p?.revenue_per_visitor)} />
        <Stat label="Bounce rate" value={fmt.pct(c.bounce_rate)} change={fmt.change(c.bounce_rate, p?.bounce_rate)} invert />
        <Stat label="Visit length" value={fmt.duration(c.avg_visit_seconds)} change={fmt.change(c.avg_visit_seconds, p?.avg_visit_seconds)} />
        {live.data && <Stat label="Online now" value={fmt.num(live.data.online)} />}
      </div>
      <Card>
        <TrafficChart series={o.data.series} interval={o.data.interval} notes={o.data.notes} />
      </Card>
      <div className="grid-2">
        {BREAKDOWNS.map((b) => (
          <Breakdown key={b.title} base={props.base} qs={props.qs} title={b.title} tabs={b.tabs} />
        ))}
      </div>
    </>
  );
}

function Breakdown(props: { base: string; qs: string; title: string; tabs: { value: string; label: string }[] }) {
  const [dim, setDim] = useState(props.tabs[0]!.value);
  const [metric, setMetric] = useState<"visitors" | "revenue">("visitors");
  const { data, error } = useApi(`${props.base}/breakdown/${dim}?${props.qs}&limit=12`);
  const label = (r: any) => {
    const v = r.value ?? "(none)";
    if (dim === "channel") return CHANNEL_LABEL[v] ?? v;
    if (dim === "country") return `${flag(v)} ${v}`;
    return v;
  };
  return (
    <Card
      title={<Tabs small value={dim} options={props.tabs} onChange={setDim} />}
      action={<Tabs small value={metric} options={[{ value: "visitors", label: "Visitors" }, { value: "revenue", label: "Revenue" }]} onChange={setMetric} />}
    >
      <ErrorNote error={error} />
      {!data ? (
        <Loading />
      ) : (
        <BarTable
          rows={metric === "revenue" ? [...data.rows].sort((a: any, b: any) => b.revenue - a.revenue).filter((r: any) => r.revenue > 0) : data.rows}
          label={label}
          value={(r) => (metric === "revenue" ? r.revenue : r.visitors)}
          format={metric === "revenue" ? (n) => fmt.money(n, 0) : fmt.num}
          columns={metric === "visitors" ? [{ label: "", render: (r) => (r.revenue > 0 ? fmt.money(r.revenue, 0) : "") }] : [{ label: "", render: (r) => `${fmt.num(r.payers)} paid` }]}
          onClick={dim === "event" ? undefined : (r) => filterBy(dim, r.value)}
          empty={metric === "revenue" ? "No revenue linked to these yet." : undefined}
        />
      )}
    </Card>
  );
}

// ───────────── revenue ─────────────

function Revenue(props: { base: string; qs: string }) {
  const r = useApi(`${props.base}/revenue?${props.qs}`);
  const feed = useApi(`${props.base}/payments?${props.qs}&limit=50`);
  if (r.error) return <ErrorNote error={r.error} />;
  if (!r.data) return <Loading />;
  const d = r.data;
  return (
    <>
      <div className="stats-row">
        <Stat label="Gross revenue" value={fmt.money(d.gross)} accent />
        <Stat label="Net" value={fmt.money(d.net)} hint="After store and payment fees, where known" />
        <Stat label="MRR" value={fmt.money(d.mrr)} />
        <Stat label="Active subscriptions" value={fmt.num(d.active_subscriptions)} />
        <Stat label="Refunds" value={fmt.money(Math.abs(d.refunds))} />
        <Stat label="Unattributed" value={fmt.money(d.unattributed)} hint="Payments we couldn't link to a visitor or install" />
      </div>
      <div className="grid-2">
        <Card title="By product">
          <BarTable rows={d.by_product} label={(x) => x.value ?? "(none)"} value={(x) => x.revenue} format={(n) => fmt.money(n, 0)} columns={[{ label: "", render: (x) => `${x.payments}×` }]} />
        </Card>
        <Card title="By platform">
          <BarTable rows={d.by_platform} label={(x) => x.value ?? "(none)"} value={(x) => x.revenue} format={(n) => fmt.money(n, 0)} />
        </Card>
        <Card title="By type">
          <BarTable rows={d.by_kind} label={(x) => x.value} value={(x) => Math.abs(x.revenue)} format={(n) => fmt.money(n, 0)} />
        </Card>
        <Card title="By country">
          <BarTable rows={d.by_country} label={(x) => `${flag(x.value)} ${x.value ?? "?"}`} value={(x) => x.revenue} format={(n) => fmt.money(n, 0)} />
        </Card>
      </div>
      <Card title="Payments" pad={false}>
        {!feed.data ? <Loading /> : <PaymentsTable rows={feed.data} />}
      </Card>
    </>
  );
}

function PaymentsTable(props: { rows: any[] }) {
  if (props.rows.length === 0) return <Empty>No payments in this period.</Empty>;
  return (
    <table className="table">
      <thead>
        <tr>
          <th>When</th>
          <th>Amount</th>
          <th>Product</th>
          <th>Came from</th>
          <th>Where</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((p) => (
          <tr key={p.id}>
            <td className="muted">{fmt.date(p.occurred_at)}</td>
            <td className={p.usd_gross < 0 ? "bad" : "strong"}>
              {fmt.money(p.usd_gross)} {p.currency !== "USD" && <span className="muted small">({p.gross} {p.currency})</span>} {p.kind !== "new" && p.kind !== "one_time" && <Pill>{p.kind}</Pill>}
            </td>
            <td>{p.product_id ?? "—"}</td>
            <td>{p.visitor_id ? <Link to={`journeys?journey=${p.visitor_id}`}>{p.first_source ?? "Unknown"}</Link> : <span className="muted">Unattributed</span>}</td>
            <td className="muted">
              {flag(p.country)} {p.platform} · {p.provider}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ───────────── attribution ─────────────

function Attribution(props: { base: string; qs: string }) {
  const [by, setBy] = useState("source");
  const [model, setModel] = useState("first");
  const { data, error } = useApi(`${props.base}/attribution?${props.qs}&by=${by}&model=${model}`);
  return (
    <Card
      title={<Tabs small value={by} onChange={setBy} options={[{ value: "source", label: "Source" }, { value: "channel", label: "Channel" }, { value: "campaign", label: "Campaign" }, { value: "landing", label: "Landing page" }, { value: "referrer", label: "Referrer" }]} />}
      action={<Tabs small value={model} onChange={setModel} options={[{ value: "first", label: "First touch" }, { value: "last", label: "Last touch" }]} />}
      pad={false}
    >
      <ErrorNote error={error} />
      {!data ? (
        <Loading />
      ) : data.rows.length === 0 ? (
        <Empty>No visitors in this period.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{by === "landing" ? "Landing page" : by[0]!.toUpperCase() + by.slice(1)}</th>
              <th className="num">Visitors</th>
              <th className="num">Paying</th>
              <th className="num">Conversion</th>
              <th className="num">Revenue</th>
              <th className="num">Per visitor</th>
              <th className="num">LTV</th>
              <th className="num">Days to pay</th>
              <th className="num">Refunds</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r: any) => (
              <tr key={r.value ?? "none"} className="clickable" onClick={() => filterBy(by === "landing" ? "entry_page" : by, r.value)}>
                <td>{by === "channel" ? (CHANNEL_LABEL[r.value] ?? r.value) : (r.value ?? "(none)")}</td>
                <td className="num">{fmt.num(r.visitors)}</td>
                <td className="num">{fmt.num(r.payers)}</td>
                <td className="num">{fmt.pct(r.conversion_rate, 2)}</td>
                <td className="num strong">{fmt.money(r.revenue)}</td>
                <td className="num">{fmt.money(r.revenue_per_visitor)}</td>
                <td className="num">{r.payers ? fmt.money(r.ltv_per_payer) : "—"}</td>
                <td className="num">{r.payers ? r.avg_days_to_pay.toFixed(1) : "—"}</td>
                <td className="num">{r.payers ? fmt.pct(r.refund_rate, 0) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

// ───────────── funnels ─────────────

type Step = { kind: "page"; path: string } | { kind: "event"; name: string } | { kind: "payment" };

function Funnels(props: { base: string; qs: string; projectId: string }) {
  const saved = useApi<any[]>(`${props.base}/funnels`);
  const [steps, setSteps] = useState<Step[]>([{ kind: "page", path: "/" }, { kind: "page", path: "/pricing" }, { kind: "payment" }]);
  const [windowHours, setWindowHours] = useState(24);
  const [group, setGroup] = useState("");
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");

  const run = async () => {
    setError(null);
    try {
      setResult(await api(`${props.base}/funnel?${props.qs}`, { method: "POST", body: { steps, window_hours: windowHours, group_by: group || undefined } }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.qs]);

  const set = (i: number, s: Step) => setSteps(steps.map((x, j) => (j === i ? s : x)));
  const max = result?.steps?.[0]?.visitors || 1;
  return (
    <div className="grid-side">
      <Card title="Steps">
        {steps.map((s, i) => (
          <div key={i} className="step-edit">
            <span className="step-n">{i + 1}</span>
            <select className="select" value={s.kind} onChange={(e) => set(i, e.target.value === "payment" ? { kind: "payment" } : e.target.value === "event" ? { kind: "event", name: "" } : { kind: "page", path: "/" })}>
              <option value="page">Visited page</option>
              <option value="event">Did event</option>
              <option value="payment">Paid</option>
            </select>
            {s.kind === "page" && <input className="input" value={s.path} placeholder="/pricing or /blog/*" onChange={(e) => set(i, { kind: "page", path: e.target.value })} />}
            {s.kind === "event" && <input className="input" value={s.name} placeholder="signup" onChange={(e) => set(i, { kind: "event", name: e.target.value })} />}
            {steps.length > 2 && (
              <button className="link" onClick={() => setSteps(steps.filter((_, j) => j !== i))} aria-label="Remove step">
                ×
              </button>
            )}
          </div>
        ))}
        {steps.length < 10 && (
          <button className="btn small" onClick={() => setSteps([...steps, { kind: "event", name: "" }])}>
            + Step
          </button>
        )}
        <div className="form-row">
          <label>
            Within
            <select className="select" value={windowHours} onChange={(e) => setWindowHours(Number(e.target.value))}>
              <option value={1}>1 hour</option>
              <option value={24}>1 day</option>
              <option value={168}>7 days</option>
              <option value={720}>30 days</option>
            </select>
          </label>
          <label>
            Split by
            <select className="select" value={group} onChange={(e) => setGroup(e.target.value)}>
              <option value="">Nothing</option>
              <option value="channel">Channel</option>
              <option value="source">Source</option>
              <option value="platform">Platform</option>
              <option value="device">Device</option>
              <option value="country">Country</option>
            </select>
          </label>
        </div>
        <div className="form-row">
          <button className="btn primary" onClick={run}>
            Show funnel
          </button>
        </div>
        <div className="form-row">
          <input className="input" placeholder="Name to save as" value={name} onChange={(e) => setName(e.target.value)} />
          <button
            className="btn"
            disabled={!name}
            onClick={async () => {
              await api(`${props.base}/funnels`, { method: "POST", body: { name, steps, window_hours: windowHours } });
              setName("");
              saved.reload();
            }}
          >
            Save
          </button>
        </div>
        {saved.data && saved.data.length > 0 && (
          <div className="saved">
            <div className="side-label">Saved</div>
            {saved.data.map((f) => (
              <div key={f.id} className="saved-row">
                <button
                  className="link"
                  onClick={() => {
                    setSteps(f.steps);
                    setWindowHours(f.window_hours);
                  }}
                >
                  {f.name}
                </button>
                <button
                  className="link muted"
                  onClick={async () => {
                    await api(`/funnels/${f.id}`, { method: "DELETE" });
                    saved.reload();
                  }}
                >
                  delete
                </button>
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card title="Conversion">
        <ErrorNote error={error} />
        {!result ? (
          <Loading />
        ) : (
          <div className="funnel">
            {result.steps.map((s: any, i: number) => (
              <div key={i} className="funnel-step">
                <div className="funnel-label">
                  <span>
                    {i + 1}. {s.label}
                  </span>
                  <span className="muted small">
                    {i > 0 && `${fmt.pct(s.conversion_from_previous)} of previous`}
                    {s.median_seconds_from_previous !== null && i > 0 && ` · median ${fmt.duration(s.median_seconds_from_previous)}`}
                  </span>
                </div>
                <div className="funnel-bar">
                  <span style={{ width: `${(s.visitors / max) * 100}%` }} />
                  <strong>{fmt.num(s.visitors)}</strong>
                  <span className="muted">{fmt.pct(s.conversion_from_start)}</span>
                </div>
              </div>
            ))}
            {result.by_group && (
              <table className="table">
                <thead>
                  <tr>
                    <th>{group}</th>
                    {result.steps.map((_: any, i: number) => (
                      <th key={i} className="num">
                        {i + 1}
                      </th>
                    ))}
                    <th className="num">Overall</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(result.by_group as Record<string, number[]>)
                    .sort((a, b) => b[1][0]! - a[1][0]!)
                    .map(([g, counts]) => (
                      <tr key={g}>
                        <td>{group === "channel" ? (CHANNEL_LABEL[g] ?? g) : g}</td>
                        {counts.map((n, i) => (
                          <td key={i} className="num">
                            {fmt.num(n)}
                          </td>
                        ))}
                        <td className="num strong">{fmt.pct(counts[0] ? counts[counts.length - 1]! / counts[0] : 0)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}

// ───────────── journeys ─────────────

function Journeys(props: { base: string; qs: string }) {
  const loc = useLocation();
  const selected = new URLSearchParams(loc.search).get("journey");
  const { data, error } = useApi(`${props.base}/journeys?${props.qs}`);
  if (selected) return <Journey base={props.base} visitor={selected} />;
  return (
    <div className="grid-2">
      <Card title="Paying customers" pad={false}>
        <ErrorNote error={error} />
        {!data ? (
          <Loading />
        ) : data.payers.length === 0 ? (
          <Empty>No attributed payments in this period.</Empty>
        ) : (
          <table className="table">
            <tbody>
              {data.payers.map((p: any) => (
                <tr key={p.visitor_id} className="clickable" onClick={() => setQuery({ journey: p.visitor_id })}>
                  <td>
                    {flag(p.country)} <strong>{p.first_source ?? "Unknown"}</strong>
                    <div className="muted small">
                      {p.platform} · landed on {p.first_landing || "—"}
                    </div>
                  </td>
                  <td className="num strong">{fmt.money(p.revenue)}</td>
                  <td className="num muted">{fmt.ago(p.first_payment)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Paths that led to a payment">
        {!data ? (
          <Loading />
        ) : (
          <BarTable rows={data.paths} label={(r) => <span className="path">{r.route}</span>} value={(r) => r.visitors} valueLabel="payers" empty="No paths yet." />
        )}
      </Card>
    </div>
  );
}

function Journey(props: { base: string; visitor: string }) {
  const { data, error } = useApi(`${props.base}/journeys/${props.visitor}`);
  return (
    <Card title="Customer journey" action={<button className="btn small" onClick={() => setQuery({ journey: null })}>Back</button>}>
      <ErrorNote error={error} />
      {!data ? (
        <Loading />
      ) : (
        <>
          {data.identity && (
            <div className="stats-row">
              <Stat label="First came from" value={data.identity.first_source ?? "—"} />
              <Stat label="Landed on" value={data.identity.first_landing || "—"} />
              <Stat label="First seen" value={fmt.date(data.identity.first_seen)} />
              <Stat label="Platform" value={`${flag(data.identity.country)} ${data.identity.platform}`} />
            </div>
          )}
          <ol className="timeline">
            {data.timeline.filter((t: any) => t.name !== "$leave").map((t: any, i: number) => (
              <li key={i} className={t.type === "payment" ? "pay" : t.is_entry ? "entry" : ""}>
                <span className="muted small">{fmt.date(t.ts)}</span>
                {t.type === "payment" ? (
                  <strong>
                    Paid {fmt.money(t.usd_gross)} · {t.product_id ?? t.provider} ({t.kind})
                  </strong>
                ) : (
                  <span>
                    {t.is_entry && <Pill tone="good">{t.source}</Pill>} {t.name === "pageview" || t.name === "screen" ? t.path || t.name : <code>{t.name}</code>}
                    {t.duration_ms ? <span className="muted small"> · {fmt.duration(t.duration_ms / 1000)}</span> : null}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </Card>
  );
}

// ───────────── realtime ─────────────

function Realtime(props: { base: string }) {
  const snap = useApi(`${props.base}/realtime`);
  const [events, setEvents] = useState<any[]>([]);
  const [online, setOnline] = useState<number | null>(null);
  const [connected, setConnected] = useState(false);

  // the per-page and per-source panels come from the snapshot: refresh it now and then
  useEffect(() => {
    const t = setInterval(() => snap.reload(), 15000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap.reload]);

  useEffect(() => {
    if (snap.data) {
      setEvents(snap.data.events);
      setOnline(snap.data.online);
    }
  }, [snap.data]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    const open = async () => {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/api${props.base}/live?${await tokenQuery()}`);
      ws.onopen = () => setConnected(true);
      ws.onmessage = (m) => {
        const msg = JSON.parse(m.data);
        if (msg.type === "events") setEvents((prev) => [...[...msg.events].reverse(), ...prev].slice(0, 100));
        if (msg.type === "payment") setEvents((prev) => [{ ...msg, name: "$payment" }, ...prev].slice(0, 100));
        if (typeof msg.online === "number") setOnline(msg.online);
      };
      ws.onclose = () => {
        setConnected(false);
        if (!closed) retry = setTimeout(open, 3000);
      };
    };
    open();
    return () => {
      closed = true;
      clearTimeout(retry);
      ws?.close();
    };
  }, [props.base]);

  const d = snap.data;
  return (
    <>
      <div className="stats-row">
        <Stat label="Online now" value={online === null ? "—" : fmt.num(online)} accent />
        <Stat label="Live" value={connected ? "Connected" : "Connecting…"} />
      </div>
      <div className="grid-2">
        <Card title="Latest activity" pad={false}>
          {events.length === 0 ? (
            <Empty>Waiting for visitors…</Empty>
          ) : (
            <table className="table">
              <tbody>
                {events.map((e, i) => (
                  <tr key={i} className={e.name === "$payment" ? "pay-row" : ""}>
                    <td className="muted small">{new Date(e.ts).toLocaleTimeString()}</td>
                    <td>
                      {e.name === "$payment" ? (
                        <strong>💰 {fmt.money(e.usd)} from {e.source ?? "unknown"}</strong>
                      ) : (
                        <>
                          {flag(e.country)} {e.name === "pageview" || e.name === "screen" ? e.path : <code>{e.name}</code>}
                        </>
                      )}
                    </td>
                    <td className="muted small">{e.source ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <div className="stack">
          <Card title="Pages right now">{d ? <BarTable rows={d.by_path} label={(r) => r.path} value={(r) => r.visitors} /> : <Loading />}</Card>
          <Card title="Sources right now">{d ? <BarTable rows={d.by_source} label={(r) => r.source} value={(r) => r.visitors} /> : <Loading />}</Card>
        </div>
      </div>
    </>
  );
}

// ───────────── errors ─────────────

function Errors(props: { base: string; qs: string }) {
  const { data, error } = useApi(`${props.base}/errors?${props.qs}`);
  const vit = useApi(`${props.base}/vitals?${props.qs}`);
  return (
    <>
      {vit.data && vit.data.rows.length > 0 && (
        <div className="stats-row">
          {vit.data.rows.map((v: any) => (
            <Stat key={v.metric} label={`${v.metric} (p75)`} value={v.metric === "CLS" ? v.p75.toFixed(3) : `${Math.round(v.p75)} ms`} hint={`${fmt.pct(v.good, 0)} good`} />
          ))}
        </div>
      )}
      <Card title="Errors and crashes" pad={false}>
        <ErrorNote error={error} />
        {!data ? (
          <Loading />
        ) : data.groups.length === 0 ? (
          <Empty>No errors in this period. 🎉</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Error</th>
                <th className="num">Times</th>
                <th className="num">Visitors</th>
                <th>Last seen</th>
              </tr>
            </thead>
            <tbody>
              {data.groups.map((g: any) => (
                <tr key={g.fingerprint}>
                  <td>
                    <code className="err">{g.message ?? g.fingerprint}</code>
                    <div className="muted small">
                      {g.platform} · {g.top_path || g.source || ""} {g.top_browser ? `· ${g.top_browser}` : ""}
                    </div>
                  </td>
                  <td className="num strong">{fmt.num(g.occurrences)}</td>
                  <td className="num">{fmt.num(g.visitors)}</td>
                  <td className="muted">{fmt.ago(g.last_seen)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

// ───────────── uptime ─────────────

function Health(props: { base: string; qs: string; projectId: string }) {
  const { data, error } = useApi(`${props.base}/uptime?${props.qs}`);
  const byMonitor = useMemo(() => {
    const m = new Map<string, any[]>();
    for (const h of data?.hourly ?? []) m.set(h.monitor_id, [...(m.get(h.monitor_id) ?? []), h]);
    return m;
  }, [data]);
  if (error) return <ErrorNote error={error} />;
  if (!data) return <Loading />;
  if (data.monitors.length === 0)
    return (
      <Empty>
        No uptime monitors. <Link to={`/settings/${props.projectId}`}>Add one in Settings</Link>: Stats checks it every minute and alerts you when it goes down.
      </Empty>
    );
  return (
    <>
      {data.monitors.map((m: any) => {
        const live = data.live?.[m.id];
        const hours = byMonitor.get(m.id) ?? [];
        return (
          <Card
            key={m.id}
            title={
              <>
                {m.name} <span className="muted small">{m.url}</span>
              </>
            }
            action={m.paused ? <Pill>Paused</Pill> : live?.down ? <Pill tone="bad">Down</Pill> : <Pill tone="good">Up</Pill>}
          >
            <div className="stats-row">
              <Stat label="Uptime" value={m.uptime === null ? "—" : fmt.pct(m.uptime, 2)} />
              <Stat label="Avg response" value={m.avg_ms ? `${m.avg_ms} ms` : "—"} />
              <Stat label="Checks" value={fmt.num(m.checks)} />
              {live?.last_ms !== undefined && <Stat label="Last check" value={`${live.last_ms} ms`} />}
            </div>
            <div className="uptime-bars">
              {hours.slice(-168).map((h: any) => (
                <span key={h.hour} className={h.failures === 0 ? "ok" : h.failures < h.checks ? "partial" : "down"} title={`${fmt.date(h.hour)}: ${h.checks - h.failures}/${h.checks} ok, ${h.avg_ms} ms`} />
              ))}
            </div>
          </Card>
        );
      })}
      <Card title="Incidents" pad={false}>
        {data.incidents.length === 0 ? (
          <Empty>No incidents in this period.</Empty>
        ) : (
          <table className="table">
            <tbody>
              {data.incidents.map((i: any) => (
                <tr key={i.id}>
                  <td>{data.monitors.find((m: any) => m.id === i.monitor_id)?.name}</td>
                  <td>{i.cause}</td>
                  <td className="muted">{fmt.date(i.started_at)}</td>
                  <td>{i.resolved_at ? <span className="muted">{fmt.duration((Date.parse(i.resolved_at) - Date.parse(i.started_at)) / 1000)}</span> : <Pill tone="bad">Ongoing</Pill>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
