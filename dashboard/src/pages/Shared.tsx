import { useEffect, useState } from "react";
import { fmt } from "../api";
import { BarTable, Card, ErrorNote, flag, Loading, Stat, TrafficChart } from "../ui";

/** Read-only public dashboard (no sign-in): visitors, pages, sources. Never revenue. */
export function Shared(props: { token: string }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch(`/api/share/${props.token}?period=30d`)
      .then(async (r) => (r.ok ? setData(await r.json()) : setError("This dashboard isn't public.")))
      .catch(() => setError("Couldn't load."));
  }, [props.token]);
  if (error) return <main className="page"><ErrorNote error={error} /></main>;
  if (!data) return <Loading />;
  return (
    <main className="page shared">
      <header className="page-head">
        <h1>{data.project.name}</h1>
        <span className="muted">last 30 days</span>
      </header>
      <div className="stats-row">
        <Stat label="Visitors" value={fmt.num(data.current.visitors)} />
        <Stat label="Pageviews" value={fmt.num(data.current.pageviews)} />
        <Stat label="Bounce rate" value={fmt.pct(data.current.bounce_rate)} />
        <Stat label="Visit length" value={fmt.duration(data.current.avg_visit_seconds)} />
      </div>
      <Card>
        <TrafficChart series={data.series.map((s: any) => ({ ...s, revenue: 0 }))} interval="day" />
      </Card>
      <div className="grid-2">
        <Card title="Sources"><BarTable rows={data.sources} label={(r) => r.value} value={(r) => r.visitors} /></Card>
        <Card title="Pages"><BarTable rows={data.pages} label={(r) => r.value} value={(r) => r.visitors} /></Card>
        <Card title="Countries"><BarTable rows={data.countries} label={(r) => `${flag(r.value)} ${r.value}`} value={(r) => r.visitors} /></Card>
      </div>
      <p className="muted small center">Analytics by Stats</p>
    </main>
  );
}
