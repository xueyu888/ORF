import { Loader2, Share2, Undo2 } from "lucide-react";
import { useCallback, useState } from "react";
import { useConfirmDialog } from "../../../components/ConfirmDialog";
import { Button } from "../../../components/ui";
import {
  sharePersonalBackground,
  withdrawCommunityBackground,
  type VisualBackgroundImage,
} from "../../../state/apiClient";
import type { VisualSkinScope } from "../visualSkinWorkbenchModel";
import {
  isPersonalBackground,
  type BackgroundSourceInfo,
  type VisualSkinRequestStatus,
} from "./visualSkinShared";

export function useCommunityBackgroundActions({
  backgroundList,
  loadScene,
  notify,
  onErrorMessage,
  scope,
}: {
  backgroundList: readonly VisualBackgroundImage[];
  loadScene: (preferredBackgroundId?: string | null, refreshIfActive?: boolean) => Promise<void>;
  notify: (message: string) => void;
  onErrorMessage: (message: string | null) => void;
  scope: VisualSkinScope;
}) {
  const confirm = useConfirmDialog();
  const [shareStatus, setShareStatus] = useState<VisualSkinRequestStatus>("idle");

  const confirmCommunityShare = useCallback((image: VisualBackgroundImage) => confirm({
    title: "把这张图片分享到社区？",
    confirmLabel: "分享到社区",
    cancelLabel: "仅保留个人图片",
    description: (
      <div className="orf-skin-community-confirmation">
        <p><strong>{image.fileName}</strong> 会生成一份独立的社区副本，当前 ORF 中的已激活成员可以选择它。</p>
        <ul>
          <li>个人原图仍然只属于你，不会改成系统资源。</li>
          <li>社区图库默认不展示作者姓名。</li>
          <li>之后可以撤回；撤回不会删除文件，也不会破坏已有使用。</li>
        </ul>
      </div>
    ),
  }), [confirm]);

  const handleCommunityShare = useCallback(async (image: VisualBackgroundImage, askForConfirmation = true) => {
    if (scope !== "personal" || !isPersonalBackground(image.id)) return;
    if (askForConfirmation && !(await confirmCommunityShare(image))) return;
    setShareStatus("loading");
    onErrorMessage(null);
    try {
      await sharePersonalBackground(image.id);
      await loadScene(image.id);
      setShareStatus("success");
      notify("已匿名分享到社区图库");
    } catch (error) {
      const message = error instanceof Error ? error.message : "分享失败";
      setShareStatus("error");
      onErrorMessage(message);
      notify(message);
    }
  }, [confirmCommunityShare, loadScene, notify, onErrorMessage, scope]);

  const handleCommunityWithdraw = useCallback(async (image: VisualBackgroundImage) => {
    const community = image.community;
    if (scope !== "personal" || !community?.canWithdraw || community.state !== "active") return;
    const confirmed = await confirm({
      title: "撤回这张社区背景？",
      confirmLabel: "撤回分享",
      cancelLabel: "继续分享",
      description: (
        <div className="orf-skin-community-confirmation">
          <p>撤回后，这张图片不再出现在其他成员的可选社区图库中。</p>
          <p>图片文件和已经保存的使用记录会继续保留，不会删除个人原图，也不会让已有界面失效。</p>
        </div>
      ),
    });
    if (!confirmed) return;

    const sourceImage = backgroundList.find((candidate) => (
      candidate.community?.shareId === community.shareId && candidate.community.role === "shared-source"
    ));
    setShareStatus("loading");
    onErrorMessage(null);
    try {
      await withdrawCommunityBackground(community.shareId);
      await loadScene(sourceImage?.id ?? image.id);
      setShareStatus("success");
      notify("社区分享已撤回，已有使用保持不变");
    } catch (error) {
      const message = error instanceof Error ? error.message : "撤回失败";
      setShareStatus("error");
      onErrorMessage(message);
      notify(message);
    }
  }, [backgroundList, confirm, loadScene, notify, onErrorMessage, scope]);

  return {
    confirmCommunityShare,
    handleCommunityShare,
    handleCommunityWithdraw,
    shareStatus,
  };
}

export function CommunityBackgroundsPanel({
  canShare,
  canWithdraw,
  onShare,
  onWithdraw,
  scope,
  selectedBackground,
  selectedBackgroundSource,
  shareStatus,
  slotLabel,
}: {
  canShare: boolean;
  canWithdraw: boolean;
  onShare: (image: VisualBackgroundImage) => void;
  onWithdraw: (image: VisualBackgroundImage) => void;
  scope: VisualSkinScope;
  selectedBackground: VisualBackgroundImage | null;
  selectedBackgroundSource: BackgroundSourceInfo | null;
  shareStatus: VisualSkinRequestStatus;
  slotLabel: string;
}) {
  if (!selectedBackground) return null;

  return (
    <div className="orf-skin-selected-meta">
      <span
        className="orf-skin-selected-file"
        title={`应用到：${slotLabel}；来源：${selectedBackgroundSource?.detailLabel ?? "未知图库"}；${selectedBackground.fileName}`}
      >
        <span>应用到：{slotLabel}</span>
        <span>来源：{selectedBackgroundSource?.detailLabel ?? "未知图库"}</span>
        <span className="orf-skin-selected-file-name">{selectedBackground.fileName}</span>
      </span>
      {scope === "personal" && (canShare || canWithdraw) && (
        <div className="orf-skin-community-actions">
          {canShare && (
            <Button type="button" variant="ghost" size="sm" onClick={() => onShare(selectedBackground)}>
              {shareStatus === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Share2 className="h-4 w-4" />}
              {selectedBackground.community?.state === "withdrawn" ? "重新分享" : "分享到社区"}
            </Button>
          )}
          {canWithdraw && (
            <Button type="button" variant="ghost" size="sm" onClick={() => onWithdraw(selectedBackground)}>
              {shareStatus === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
              撤回分享
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
