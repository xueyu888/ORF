import {
  AlertCircle,
  AtSign,
  BellRing,
  CheckCheck,
  Clock3,
  Inbox,
  MessageCircle,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "../../components/ui";
import { EmptyState, Sheet, type SheetSide } from "../../components/primitives";
import { useAttentionRealtime, useUiFeedbackActions } from "../../state/contexts";
import { useWorkbenchNavigation } from "../workbench-navigation";
import type { AttentionItem, AttentionLevel } from "./attentionTypes";

const attentionTierOrder: ReadonlyArray<Exclude<AttentionLevel, "none">> = [
  "urgent",
  "flash",
  "toast",
  "badge",
];

const attentionTierHeading: Record<Exclude<AttentionLevel, "none">, string> = {
  urgent: "强提醒",
  flash: "即时提及与私聊",
  toast: "待看提醒",
  badge: "普通未读",
};

export function iconForAttentionItem(item: AttentionItem): LucideIcon {
  if (item.source === "worklog") return Clock3;
  if (item.kind === "chat.mention" || item.kind === "comment.mention.created") return AtSign;
  if (item.source === "chat" || String(item.kind).startsWith("comment.")) return MessageCircle;
  if (item.level === "urgent") return AlertCircle;
  if (item.level === "flash") return BellRing;
  return Inbox;
}

export function attentionLevelLabel(level: Exclude<AttentionLevel, "none">) {
  if (level === "urgent") return "强";
  if (level === "flash") return "闪";
  if (level === "toast") return "新";
  return "未读";
}

export function groupAttentionItemsByLevel(items: readonly AttentionItem[]) {
  return attentionTierOrder
    .map((level) => ({
      heading: attentionTierHeading[level],
      items: items.filter((item) => item.level === level),
      level,
    }))
    .filter((group) => group.items.length > 0);
}

export function AttentionDrawer({
  onClose,
  open,
  side = "right",
}: {
  onClose: () => void;
  open: boolean;
  side?: SheetSide;
}) {
  const { attentionState, markAllNotificationsRead, markNotificationRead } = useAttentionRealtime();
  const { notify } = useUiFeedbackActions();
  const workbenchNavigation = useWorkbenchNavigation();
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [openingItemId, setOpeningItemId] = useState<string | null>(null);

  const groups = useMemo(
    () => groupAttentionItemsByLevel(attentionState.items),
    [attentionState.items],
  );
  const hasNotificationItems = attentionState.items.some((item) => item.source === "notification");

  const openItem = async (item: AttentionItem) => {
    setOpeningItemId(item.eventId);
    try {
      if (item.source === "notification") {
        await markNotificationRead(item.eventId);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "标记通知已读失败");
    } finally {
      workbenchNavigation.open(item.targetPath, { source: "notification" });
      setOpeningItemId(null);
      onClose();
    }
  };

  const handleMarkAllRead = async () => {
    if (markingAllRead) return;
    setMarkingAllRead(true);
    try {
      const updated = await markAllNotificationsRead();
      notify(updated > 0 ? `已将 ${updated} 条通知标为已读` : "没有新的未读通知");
    } catch (error) {
      notify(error instanceof Error ? error.message : "通知全部已读失败");
    } finally {
      setMarkingAllRead(false);
    }
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      side={side}
      title="待我处理"
      subtitle={attentionState.count > 0 ? `共 ${attentionState.count} 条待关注事项` : "当前没有待处理提醒"}
      ariaLabel="待我处理"
      className="orf-attention-drawer"
      bodyClassName="orf-attention-drawer-body"
      headerActions={hasNotificationItems ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={markingAllRead}
          className="orf-attention-drawer-mark-all"
          onClick={() => void handleMarkAllRead()}
        >
          <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
          <span>全部已读</span>
        </Button>
      ) : null}
      footer={attentionState.items.length > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => {
            workbenchNavigation.open("/chat/system/personalNotifications", { source: "notification" });
            onClose();
          }}
        >
          查看全部系统通知
        </Button>
      ) : null}
    >
      {groups.length === 0 ? (
        <EmptyState
          compact
          icon={<Inbox className="h-5 w-5" />}
          title="暂无待处理提醒"
          description="当有需要你响应的强提醒、私聊或提及消息时，会在这里按优先级汇总。"
        />
      ) : (
        <div className="orf-attention-drawer-groups">
          {groups.map((group) => (
            <section key={group.level} className="orf-attention-drawer-group" data-level={group.level}>
              <header className="orf-attention-drawer-group-header">
                <span>{group.heading}</span>
                <span className="orf-attention-drawer-group-count">{group.items.length}</span>
              </header>
              <div className="orf-attention-drawer-list">
                {group.items.map((item) => {
                  const Icon = iconForAttentionItem(item);
                  return (
                    <button
                      key={item.eventId}
                      type="button"
                      className="orf-attention-drawer-item"
                      data-level={item.level}
                      disabled={openingItemId === item.eventId}
                      onClick={() => void openItem(item)}
                    >
                      <span className="orf-attention-drawer-item-icon" aria-hidden="true">
                        <Icon className="h-4 w-4" />
                      </span>
                      <span className="orf-attention-drawer-item-copy">
                        <span className="orf-attention-drawer-item-title">{item.title}</span>
                        <span className="orf-attention-drawer-item-body">{item.body}</span>
                      </span>
                      <span className="orf-attention-drawer-item-level">
                        {attentionLevelLabel(item.level)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </Sheet>
  );
}
