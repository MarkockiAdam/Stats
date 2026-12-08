import { useMemo, useRef, useState, type ReactNode } from "react";
import { fmt } from "./api";
import { setQuery } from "./router";

// ───── layout bits ─────

export function Card(props: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={`card ${props.className ?? ""}`}>
      {(props.title || props.action) && (
        <header className="card-head">
          <h3>{props.title}</h3>
          {props.action}
        </header>
      )}
      <div className={props.pad === false ? "" : "card-body"}>{props.children}</div>
    </section>
  );
}

export function Empty(props: { children: ReactNode }) {
  return <div className="empty">{props.children}</div>;
}

export function Loading() {
  return <div className="loading" aria-label="Loading" />;
}

export function ErrorNote(props: { error: string | null }) {
  return props.error ? <div className="error-note">{props.error}</div> : null;
}

export function Tabs<T extends string>(props: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; small?: boolean }) {
  return (
    <div className={`tabs ${props.small ? "small" : ""}`} role="tablist">
      {props.options.map((o) => (
        <button key={o.value} role="tab" aria-selected={o.value === props.value} className={o.value === props.value ? "on" : ""} onClick={() => props.onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const PERIODS = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "12m", label: "12 months" },
  { value: "mtd", label: "Month to date" },
  { value: "ytd", label: "Year to date" },
  { value: "all", label: "All time" },
];

export function PeriodPicker(props: { value: string }) {
  return (
    <select className="select" value={props.value} onChange={(e) => setQuery({ period: e.target.value === "30d" ? null : e.target.value })} aria-label="Period">
      {PERIODS.map((p) => (
        <option key={p.value} value={p.value}>
          {p.label}
        </option>
      ))}
    </select>
  );
}

// ───── numbers ─────

export function Stat(props: { label: string; value: string; change?: { text: string; up: boolean } | null; invert?: boolean; hint?: string; accent?: boolean }) {
  const good = props.change ? (props.invert ? !props.change.up : props.change.up) : null;
  return (
    <div className={`stat ${props.accent ? "accent" : ""}`} title={props.hint}>
      <div className="stat-label">{props.label}</div>
      <div className="stat-value">{props.value}</div>
      {props.change && <div className={`stat-change ${good ? "good" : "bad"}`}>{props.change.text}</div>}
    </div>
  );
}

/** A ranked list with proportional bars: the workhorse of every breakdown. */
export function BarTable(props: {
  rows: any[];
  label: (r: any) => ReactNode;
  value: (r: any) => number;
  format?: (n: number) => string;
  columns?: { label: string; render: (r: any) => ReactNode }[];
  valueLabel?: string;
  onClick?: (r: any) => void;
  empty?: string;
}) {
  const max = Math.max(1, ...props.rows.map(props.value));
  if (props.rows.length === 0) return <Empty>{props.empty ?? "Nothing yet for this period."}</Empty>;
  return (
    <table className="bar-table">
      <thead>
        <tr>
          <th />
          {props.columns?.map((c) => (
            <th key={c.label} className="num">
              {c.label}
            </th>
          ))}
          <th className="num">{props.valueLabel ?? ""}</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r, i) => (
          <tr key={i} className={props.onClick ? "clickable" : ""} onClick={props.onClick ? () => props.onClick!(r) : undefined}>
            <td className="bar-cell">
              <span className="bar" style={{ width: `${(props.value(r) / max) * 100}%` }} />
              <span className="bar-label">{props.label(r)}</span>
            </td>
            {props.columns?.map((c) => (
              <td key={c.label} className="num muted">
                {c.render(r)}
              </td>
            ))}
            <td className="num strong">{(props.format ?? fmt.num)(props.value(r))}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ───── chart ─────

type Point = { t: string; visitors: number; revenue: number; pageviews?: number };

/** Visitors as an area, revenue as bars on its own scale. Hover shows the bucket. */
export function TrafficChart(props: { series: Point[]; interval: string; notes?: { day: string; text: string }[]; height?: number }) {
  const { series } = props;
  const W = 1000;
  const H = props.height ?? 240;
  const pad = { l: 8, r: 8, t: 16, b: 24 };
  const [hover, setHover] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);

  const geo = useMemo(() => {
    const n = series.length;
    const maxV = Math.max(1, ...series.map((p) => p.visitors));
    const maxR = Math.max(1, ...series.map((p) => p.revenue));
    const x = (i: number) => pad.l + (n <= 1 ? (W - pad.l - pad.r) / 2 : (i / (n - 1)) * (W - pad.l - pad.r));
    const y = (v: number) => pad.t + (1 - v / (maxV * 1.1)) * (H - pad.t - pad.b);
    const line = series.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.visitors).toFixed(1)}`).join("");
    const area = n ? `${line}L${x(n - 1).toFixed(1)},${H - pad.b}L${x(0).toFixed(1)},${H - pad.b}Z` : "";
    const bw = Math.max(2, ((W - pad.l - pad.r) / Math.max(1, n)) * 0.5);
    const bars = series.map((p, i) => {
      const h = (p.revenue / maxR) * (H - pad.t - pad.b) * 0.45;
      return { x: x(i) - bw / 2, y: H - pad.b - h, w: bw, h };
    });
    return { x, y, line, area, bars, maxV };
  }, [series, H]);

  if (series.length === 0) return <Empty>No data.</Empty>;
  const label = (t: string) => {
    const d = new Date(t + (t.length <= 10 ? "T00:00" : ""));
    if (props.interval === "hour") return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    if (props.interval === "month") return d.toLocaleDateString(undefined, { month: "short", year: "numeric" });
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };
  const ticks = [0, Math.floor(series.length / 2), series.length - 1].filter((v, i, a) => a.indexOf(v) === i);
  const noteDays = new Set((props.notes ?? []).map((n) => n.day));

  const onMove = (e: React.MouseEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    for (let i = 0; i < series.length; i++) if (Math.abs(geo.x(i) - px) < Math.abs(geo.x(best) - px)) best = i;
    setHover(best);
  };
  const h = hover !== null ? series[hover] : null;

  return (
    <div className="chart">
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="Visitors and revenue over time">
        <defs>
          <linearGradient id="area" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={pad.l} x2={W - pad.r} y1={pad.t + f * (H - pad.t - pad.b)} y2={pad.t + f * (H - pad.t - pad.b)} className="grid" />
        ))}
        {geo.bars.map((b, i) => b.h > 0 && <rect key={i} x={b.x} y={b.y} width={b.w} height={b.h} rx={2} className="rev-bar" />)}
        <path d={geo.area} fill="url(#area)" />
        <path d={geo.line} className="line" vectorEffect="non-scaling-stroke" />
        {series.map((p, i) => noteDays.has(p.t.slice(0, 10)) && <circle key={`n${i}`} cx={geo.x(i)} cy={H - pad.b} r={4} className="note-dot" />)}
        {hover !== null && <line x1={geo.x(hover)} x2={geo.x(hover)} y1={pad.t} y2={H - pad.b} className="cursor" vectorEffect="non-scaling-stroke" />}
        {ticks.map((i) => (
          <text key={i} x={geo.x(i)} y={H - 6} textAnchor={i === 0 ? "start" : i === series.length - 1 ? "end" : "middle"} className="tick">
            {label(series[i]!.t)}
          </text>
        ))}
      </svg>
      {h && (
        <div className="tooltip" style={{ left: `${(geo.x(hover!) / W) * 100}%` }}>
          <div className="muted">{label(h.t)}</div>
          <div>
            <strong>{fmt.num(h.visitors)}</strong> visitors
          </div>
          {h.revenue > 0 && (
            <div>
              <strong>{fmt.money(h.revenue)}</strong> revenue
            </div>
          )}
          {(props.notes ?? []).filter((n) => n.day === h.t.slice(0, 10)).map((n, i) => (
            <div key={i} className="note">
              {n.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Tiny line for the portfolio cards. */
export function Spark(props: { values: number[]; className?: string }) {
  const v = props.values;
  if (v.length < 2) return null;
  const max = Math.max(1, ...v);
  const d = v.map((n, i) => `${i ? "L" : "M"}${((i / (v.length - 1)) * 100).toFixed(1)},${(28 - (n / max) * 26).toFixed(1)}`).join("");
  return (
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" className={`spark ${props.className ?? ""}`} aria-hidden>
      <path d={d} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function Pill(props: { tone?: "good" | "bad" | "warn" | "muted"; children: ReactNode }) {
  return <span className={`pill ${props.tone ?? "muted"}`}>{props.children}</span>;
}

export function Copy(props: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="btn small"
      onClick={async () => {
        await navigator.clipboard.writeText(props.text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? "Copied" : (props.label ?? "Copy")}
    </button>
  );
}

export function CodeBlock(props: { code: string }) {
  return (
    <div className="code">
      <pre>{props.code}</pre>
      <Copy text={props.code} />
    </div>
  );
}

export const CHANNEL_LABEL: Record<string, string> = {
  direct: "Direct",
  search: "Search",
  social: "Social",
  ai: "AI assistants",
  referral: "Referral",
  email: "Email",
  paid: "Paid ads",
  campaign: "Campaign",
  app_store: "App Store",
  search_ads: "Apple Search Ads",
  internal: "Internal",
};

export function flag(country: string | null | undefined) {
  if (!country || country.length !== 2) return "🌐";
  return String.fromCodePoint(...[...country.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}
