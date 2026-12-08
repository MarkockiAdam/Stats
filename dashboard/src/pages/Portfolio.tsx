import { fmt, useApi } from "../api";
import { Link } from "../router";
import { Empty, ErrorNote, Loading, Pill, Spark, Stat } from "../ui";
import type { Me } from "../App";

type Row = {
  project: { id: string; name: string };
  visitors: number;
  prev_visitors: number;
  revenue: number;
  prev_revenue: number;
  revenue_today: number;
  mrr: number;
  open_incidents: number;
  errors_24h: number;
  spark: { day: string; visitors: number; revenue: number }[];
};

export function Portfolio(props: { projects: Me["projects"] }) {
  const { data, error } = useApi<Row[]>("/portfolio");
  if (props.projects.length === 0) {
    return (
      <div className="page">
        <h1>Welcome</h1>
        <Empty>
          No projects yet. <Link to="/account?new=1">Create your first project</Link>, then add a website or app to it.
        </Empty>
      </div>
    );
  }
  const total = (k: keyof Row) => (data ?? []).reduce((s, r) => s + Number(r[k] ?? 0), 0);
  return (
    <div className="page">
      <header className="page-head">
        <h1>All projects</h1>
        <span className="muted">last 30 days</span>
      </header>
      <ErrorNote error={error} />
      {!data ? (
        <Loading />
      ) : (
        <>
          <div className="stats-row">
            <Stat label="Revenue" value={fmt.money(total("revenue"))} change={fmt.change(total("revenue"), total("prev_revenue"))} accent />
            <Stat label="MRR" value={fmt.money(total("mrr"))} />
            <Stat label="Today" value={fmt.money(total("revenue_today"))} />
            <Stat label="Visitors" value={fmt.num(total("visitors"))} change={fmt.change(total("visitors"), total("prev_visitors"))} />
          </div>
          <div className="grid-cards">
            {data.map((r) => (
              <Link key={r.project.id} to={`/p/${r.project.id}`} className="project-card">
                <div className="project-card-head">
                  <h3>{r.project.name}</h3>
                  {r.open_incidents > 0 && <Pill tone="bad">Down</Pill>}
                  {r.errors_24h > 0 && <Pill tone="warn">{r.errors_24h} errors</Pill>}
                </div>
                <div className="project-card-nums">
                  <div>
                    <div className="big-num">{fmt.money(r.revenue)}</div>
                    <div className="muted small">revenue {fmt.change(r.revenue, r.prev_revenue)?.text ?? ""}</div>
                  </div>
                  <div>
                    <div className="big-num">{fmt.num(r.visitors)}</div>
                    <div className="muted small">visitors {fmt.change(r.visitors, r.prev_visitors)?.text ?? ""}</div>
                  </div>
                  {r.mrr > 0 && (
                    <div>
                      <div className="big-num">{fmt.money(r.mrr)}</div>
                      <div className="muted small">MRR</div>
                    </div>
                  )}
                </div>
                <Spark values={r.spark.map((s) => s.visitors)} />
                <Spark values={r.spark.map((s) => s.revenue)} className="rev" />
              </Link>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
