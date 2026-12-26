import { navItems, quickActions } from "../config/navigation";
import { canShowFrontendPath } from "../config/frontendVisibility";
import { feedbackWebContribution } from "../feedback/feedbackWebContribution";
import { useAuthSession } from "../state/contexts";
import { Dialog } from "./primitives/Dialog";

export function ShortcutHelp({ close }: { close: () => void }) {
  const { currentUser } = useAuthSession();
  const groups = {
    全局: [
      { key: "Ctrl/⌘ K", label: "命令面板" },
      ...quickActions.flatMap(item => item.shortcut && (item.action !== "createIssue" || feedbackWebContribution.canCreate(currentUser))
        ? [{ key: item.shortcut, label: item.label }] : []),
      { key: "Esc", label: "关闭或返回" },
    ],
    快速前往: navItems.flatMap(page => page.chord && canShowFrontendPath(currentUser, page.path)
      ? [{ key: "G " + page.chord, label: page.label }] : []),
    问题与收件箱: [
      { key: "J / K", label: "下一个 / 上一个" }, { key: "Enter", label: "打开问题" },
      { key: "F", label: "筛选问题" }, { key: "E", label: "标为已读" },
      ...feedbackWebContribution.fieldShortcuts,
    ],
  };
  return <Dialog open title="键盘快捷键" onClose={close} size="lg" bodyClassName="orf-shortcuts">
    {Object.entries(groups).map(([name, entries]) => <section key={name}><h3>{name}</h3>
      {entries.map(({ key, label }) => <div key={key}>{label}<kbd>{key.toUpperCase()}</kbd></div>)}
    </section>)}
  </Dialog>;
}
