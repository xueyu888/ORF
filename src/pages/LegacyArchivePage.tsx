import { Archive, ArrowLeft, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { LegacyLedger } from "@orf/contracts/types/orf";
import { useWorkbenchNavigation } from "../features/workbench-navigation";
import { apiJson } from "../state/apiClient";
import "../styles/pages/legacy-archive.css";

export function LegacyArchivePage() {
  const { current, updateCurrentViewport } = useWorkbenchNavigation();
  const expanded = current?.routeKey === "archive" && current.viewport?.anchorId === "legacy-ledger";
  return (
    <section className="legacy-archive" aria-labelledby="legacy-heading">
      <Archive aria-hidden="true" size={25} />
      <h1 id="legacy-heading">旧目标与结算体系已退役</h1>
      <p>历史记录已封存，无法继续提交或修改。请前往「我的工作」查看和跟进问题。</p>
      <Link to="/my-issues"><ArrowLeft size={15} aria-hidden="true" />返回我的工作</Link>
      <Link to="/points">前往积分统计<ChevronRight size={15} aria-hidden="true" /></Link>
      <details open={expanded} onToggle={(event) => {
        const open = event.currentTarget.open;
        if (open !== expanded) updateCurrentViewport({
          containerId: "window",
          scrollTop: window.scrollY,
          anchorId: open ? "legacy-ledger" : undefined,
        });
      }}>
        <summary><ChevronRight aria-hidden="true" size={16} />核对历史积分流水</summary>
        {expanded && <Ledger />}
      </details>
    </section>
  );
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false });

function Ledger() {
  const [ledger, setLedger] = useState<LegacyLedger | "loading" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void apiJson<LegacyLedger>("/api/archive/legacy-ledger", { cache: "no-store", signal })
      .then((data) => { if (!signal.aborted) setLedger(data); })
      .catch(() => { if (!signal.aborted) setLedger("error"); });
    return () => controller.abort();
  }, []);

  if (ledger === "loading") return <p role="status">正在读取历史流水…</p>;
  if (ledger === "error") return <p role="alert">暂时无法读取历史流水，请收起后重新展开。</p>;

  return (
    <>
      <p>{ledger.scope === "team" ? "本团队" : "本人"}共 {ledger.entries.length} 笔，合计 {ledger.totalPoints} 分</p>
      {ledger.scope === "team" && (
        <p>结算 {ledger.settlement.count} 次，共 {ledger.settlement.totalPoints} 分，归属期更正 {ledger.settlement.correctionCount} 次</p>
      )}
      {ledger.entries.length > 0 && (
        <table aria-label="历史积分流水">
          <thead><tr><th scope="col">入账时间</th><th scope="col">成员</th><th scope="col">积分</th></tr></thead>
          <tbody>
            {ledger.entries.map((entry) => (
              <tr key={entry.id}>
                <td><time dateTime={entry.createdAt}>{dateFormat.format(new Date(entry.createdAt))}</time></td>
                <td>{entry.memberName}</td>
                <td>{entry.points}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
