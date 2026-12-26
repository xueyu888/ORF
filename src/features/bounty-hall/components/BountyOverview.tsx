import { CalendarCheck, ClipboardList, ShieldAlert, UserCheck, UsersRound } from "lucide-react";

export function BountyOverview({
  challengerCount,
  cycle,
  openCount,
  publicCount,
  recruitmentCount,
}: {
  challengerCount: number;
  cycle: string;
  openCount: number;
  publicCount: number;
  recruitmentCount: number;
}) {
  const stats = [
    { icon: UsersRound, label: "公开悬赏", value: publicCount, tone: "accent" },
    { icon: ClipboardList, label: "开放中", value: openCount, tone: "success" },
    { icon: UserCheck, label: "挑战者", value: challengerCount, tone: "info" },
    { icon: ShieldAlert, label: "征召", value: recruitmentCount, tone: "warning" },
  ];

  return (
    <section className="orf-card bounty-overview-band" aria-label="悬赏大厅概览">
      <div className="bounty-cycle" title={cycle}>
        <CalendarCheck aria-hidden="true" />
        <span>当前周期 · {cycle}</span>
      </div>
      <dl className="bounty-stat-grid">
        {stats.map(({ icon: Icon, label, value, tone }) => (
          <div className="bounty-stat-card" data-tone={tone} key={label}>
            <dt><Icon aria-hidden="true" />{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
