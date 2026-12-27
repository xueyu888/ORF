import { navItems, quickActions } from "../config/navigation";
import { canShowFrontendPath } from "../config/frontendVisibility";
import { feedbackWebContribution } from "../feedback/feedbackWebContribution";
import { useAuthSession } from "../state/contexts";
import { Dialog } from "./primitives/Dialog";

type ShortcutEntry = {
  key: string;
  label: string;
};

export function ShortcutHelp({ close }: { close: () => void }) {
  const { currentUser } = useAuthSession();
  const quickNavigate: ShortcutEntry[] = navItems.flatMap((page) =>
    page.chord && canShowFrontendPath(currentUser, page.path)
      ? [{ key: `G ${page.chord.toUpperCase()}`, label: page.label }]
      : [],
  );
  const groups: Array<{ name: string; entries: ShortcutEntry[] }> = [
    {
      name: "全局",
      entries: [
        { key: "Ctrl/⌘ + K", label: "搜索或操作当前问题" },
        ...quickActions.flatMap((item) =>
          item.shortcut && (item.action !== "createIssue" || feedbackWebContribution.canCreate(currentUser))
            ? [{ key: item.shortcut.toUpperCase(), label: item.label }]
            : [],
        ),
        { key: "Esc", label: "返回或取消" },
      ],
    },
    ...(quickNavigate.length > 0 ? [{ name: "快速前往", entries: quickNavigate }] : []),
    {
      name: "列表与看板",
      entries: [
        { key: "J / K", label: "下一条 / 上一条" },
        { key: "↑ / ↓", label: "方向键切换" },
        { key: "X", label: "勾选当前问题" },
        { key: "Shift + 点击 / ↑ / ↓", label: "范围多选" },
        { key: "Space", label: "快速预览" },
        { key: "Enter", label: "打开问题" },
        { key: "F 或 /", label: "筛选问题" },
        ...feedbackWebContribution.fieldShortcuts.map((item) => ({
          key: item.key.toUpperCase(),
          label: item.label,
        })),
        { key: "I", label: "指派给我" },
        { key: "⌘/Ctrl + Shift + .", label: "复制 Git 分支名" },
        { key: "⌘/Ctrl + Shift + C", label: "复制问题编号" },
      ],
    },
    {
      name: "待分诊",
      entries: [
        { key: "1", label: "采纳问题" },
        { key: "2", label: "标记重复" },
        { key: "3", label: "取消问题" },
      ],
    },
    {
      name: "收件箱",
      entries: [
        { key: "J / K", label: "下一条 / 上一条" },
        { key: "↑ / ↓", label: "方向键切换" },
        { key: "E", label: "标为已读" },
        { key: "H", label: "稍后提醒" },
        { key: "M", label: "静音通知" },
        { key: "Enter", label: "完整页面打开" },
      ],
    },
  ];

  return (
    <Dialog open title="键盘快捷键" onClose={close} size="lg" bodyClassName="orf-shortcuts">
      {groups.map(({ name, entries }) => (
        <section key={name}>
          <h3>{name}</h3>
          {entries.map(({ key, label }) => (
            <div key={`${name}:${key}`}>
              {label}
              <kbd>{key}</kbd>
            </div>
          ))}
        </section>
      ))}
    </Dialog>
  );
}
