import { ChevronDown, Pencil } from "lucide-react";
import { Link } from "react-router-dom";
import { feedbackIssueHref } from "@orf/feedback-module/contracts";
import {
  legacyPointsPeriod, type LegacyPointEntry, type PointsLeaderboardDetailItem,
  type PointsLeaderboardResult, type PointsLeaderboardRow,
} from "@orf/contracts/domain/pointsLeaderboard";
import { Avatar, Card, EmptyState, IconButton } from "../../components/ui";
import type { EditorTarget } from "./PointEditor";

const numberFormat = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const formatPoints = (value: number) => numberFormat.format(Math.round(value * 100) / 100);
type Edit = (target: EditorTarget) => void;
type BoardProps = { result: PointsLeaderboardResult; onEdit?: Edit };

function Detail({ item, member, onEdit }: { item: PointsLeaderboardDetailItem; member?: string; onEdit?: Edit }) {
  return (
    <div className={onEdit ? "points-detail has-edit-column" : "points-detail"}>
      <div className="points-copy">
        <div className="points-line">
          {member && <strong>{member}</strong>}
          {item.sourceKind === "legacy" && <>
            <span className="points-badge points-legacy">旧目标</span>{item.objectiveTitle ?? "原目标已封存"}
          </>}
          {item.sourceKind === "issue" && <>
            {item.issueId ? <Link to={feedbackIssueHref(item.issueKey)}>{item.issueKey}</Link>
              : <span>{item.issueKey}（已删除）</span>}
            {item.grade && <span className="points-badge">{item.grade}</span>}
            <span>{item.issueTitle}</span>
          </>}
          {item.sourceKind === "special" && <span className="points-badge points-special">{item.specialCategory}</span>}
        </div>
        <div className="points-meta">
          {item.sourceKind === "legacy" ? legacyPointsPeriod(item) : <>{item.billingMonth}{item.note && " · " + item.note}</>}
        </div>
      </div>
      <strong className={item.points < 0 ? "points-negative" : ""}>{formatPoints(item.points)}</strong>
      {item.sourceKind !== "legacy" && onEdit &&
        <IconButton label="编辑积分" icon={Pencil} onClick={() => onEdit({ kind: "edit", record: item })} />}
    </div>
  );
}

function RankChange({ row }: { row: PointsLeaderboardRow }) {
  if (row.rankChange === "unavailable") return null;
  const delta = (row.previousRank ?? row.rank) - row.rank;
  const label = { new: "新上榜", flat: "持平", up: "↑ " + delta, down: "↓ " + -delta }[row.rankChange];
  return <span className={"points-change is-" + row.rankChange} title="较上期排名">{label}</span>;
}

function Ranking({ row, leader, onEdit }: { row: PointsLeaderboardRow; leader: number; onEdit?: Edit }) {
  const ratio = leader > 0 ? Math.max(0, row.totalPoints / leader) : 0;
  return (
    <details className="points-ranking">
      <summary>
        <span className="points-rank" data-rank={row.rank}>{row.rank}</span>
        <div className="points-person"><Avatar name={row.memberName} avatarUrl={row.avatarUrl} />
          <strong>{row.memberName}</strong>
        </div>
        <RankChange row={row} />
        <div className="points-composition">
          <div className="points-track"><span style={{ width: ratio * 100 + "%" }} /></div>
          <div className="points-breakdown">
            <span>Issue {formatPoints(row.issuePoints)}</span>
            <span>特殊 {formatPoints(row.specialPoints)}</span>
            <span>旧目标 {formatPoints(row.legacyPoints)}</span>
          </div>
        </div>
        <strong className={"points-total" + (row.totalPoints < 0 ? " points-negative" : "")}>{formatPoints(row.totalPoints)}</strong>
        <ChevronDown aria-hidden size={16} />
      </summary>
      <div className="points-details">
        {row.entries.map(item => <Detail key={item.sourceKind + item.id} item={item} onEdit={onEdit} />)}
      </div>
    </details>
  );
}

function LegacyNotice({ entries, label }: { entries: LegacyPointEntry[]; label: string }) {
  if (!entries.length) return null;
  return (
    <details className="points-notice">
      <summary>{label} · {entries.length} 笔</summary>
      {entries.map(item => <Detail key={item.id} item={item} member={item.memberName} />)}
    </details>
  );
}

export function PointsBoard({ result, onEdit }: BoardProps) {
  return (
    <>
      <Card className="points-board">
        {result.rows.length ? <>
          <div className="points-columns" aria-hidden>
            <span>排名</span><span>成员</span><span>{result.range === "all" ? "" : "较上期"}</span>
            <span>积分构成</span><span>总积分</span>
          </div>
          {result.rows.map(row => <Ranking key={row.userId} row={row} leader={result.rows[0].totalPoints} onEdit={onEdit} />)}
        </> : <EmptyState title="本期暂无积分" description="可切换到其他月份或查看全部时间。" />}
      </Card>
      <LegacyNotice entries={result.crossingLegacyEntries} label="旧目标跨越本期边界，未计入" />
      <LegacyNotice entries={result.unassignedLegacyEntries}
        label={"旧目标归属未知，" + (result.range === "all" ? "已计入全部时间" : "未计入本期")} />
    </>
  );
}

export function SpecialRecords({ result, onEdit }: BoardProps) {
  const entries = result.rows.flatMap(row => row.entries.flatMap(item => item.sourceKind === "special"
    ? [{ member: row.memberName, item }] : []));
  entries.sort((a, b) => b.item.billingMonth.localeCompare(a.item.billingMonth) || b.item.createdAt.localeCompare(a.item.createdAt));
  return (
    <Card className="points-specials">
      {entries.length ? entries.map(({ member, item }) => <Detail key={item.id} member={member} item={item} onEdit={onEdit} />)
        : <EmptyState title="本期暂无特殊分" description="点击「新增特殊分」记录管理、出差或其他加扣分。" />}
    </Card>
  );
}
