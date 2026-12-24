import { ArrowLeft, Download, Folder, Link2 } from "lucide-react";
import type { RefObject } from "react";
import { ImageCopyButton } from "../../../components/ImageCopyButton";
import type { DriveNode, DriveNodeDetails } from "../../../types/orf";
import { DriveFilePreviewSurface } from "../DriveFilePreview";
import {
  driveNodeMetaLabel,
  drivePreviewKindLabel,
  drivePreviewUrl,
  formatDriveDateTime as formatDateTime,
  formatDriveFileSize as formatFileSize,
} from "../drivePresentation";
import { iconForFile, type DriveContextOption } from "./driveBrowserTypes";
import { DriveDetailsInspector } from "./DriveDetailsInspector";

export function DrivePreviewController({
  canWrite,
  contextOptions,
  details,
  detailsLoading,
  node,
  onAddContext,
  onBackToBrowse,
  onCopyResourceLink,
  onRemoveContext,
  onRestoreNode,
  onRestoreVersion,
  previewColumnRef,
  textPreview,
  textPreviewLoading,
  uploadTarget,
}: {
  canWrite: boolean;
  contextOptions: DriveContextOption[];
  details: DriveNodeDetails | null;
  detailsLoading: boolean;
  node: DriveNode | null;
  onAddContext?: (contextKey: string) => void;
  onBackToBrowse: () => void;
  onCopyResourceLink?: (node: DriveNode) => void;
  onRemoveContext?: (linkId: string) => void;
  onRestoreNode?: () => void;
  onRestoreVersion?: (versionId: string) => void;
  previewColumnRef: RefObject<HTMLElement | null>;
  textPreview?: string;
  textPreviewLoading?: boolean;
  uploadTarget: DriveNode | null;
}) {
  const file = node?.file ?? null;
  const imagePreviewUrl = file && file.previewKind === "image" && file.previewUrl ? drivePreviewUrl(file) : null;
  const PreviewIcon = node ? (node.type === "folder" ? Folder : iconForFile(node)) : Folder;

  return (
    <section ref={previewColumnRef} className="orf-drive-preview-column" aria-label="资源预览和详情">
      <div className="orf-drive-mobile-detail-header">
        <button type="button" aria-label="返回资源浏览" onClick={onBackToBrowse}>
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div>
          <span>资源详情</span>
          <strong>{node?.name ?? "未选择资源"}</strong>
        </div>
        <small>{node ? driveNodeMetaLabel(node) : ""}</small>
      </div>
      {!node ? (
        <div className="orf-drive-preview-empty">选择文件</div>
      ) : (
        <div className="orf-drive-preview-stack">
          {node.type === "folder" ? (
            <div className="orf-drive-folder-preview">
              <div className="orf-drive-folder-preview-icon"><Folder className="h-7 w-7" /></div>
              <div>
                <strong>{node.name}</strong>
                <small>{node.deletedAt ? "已在回收站" : "文件夹"}</small>
              </div>
              <div className="orf-drive-preview-badges">
                {uploadTarget?.id === node.id && !node.deletedAt && <span>上传目标</span>}
              </div>
            </div>
          ) : file ? (
            <div className="orf-drive-preview">
              <div className="orf-drive-preview-meta">
                <div className="orf-drive-preview-title">
                  <PreviewIcon className="h-4 w-4" />
                  <div>
                    <strong>{file.fileName}</strong>
                    <small>{formatFileSize(file.fileSize)} · {file.createdByName ?? "未知成员"} · {formatDateTime(node.updatedAt)}</small>
                  </div>
                </div>
                <div className="orf-drive-preview-badges">
                  <span>v{file.latestVersionNumber ?? 1}</span>
                  <span>{drivePreviewKindLabel(file.previewKind)}</span>
                </div>
                {onCopyResourceLink && (
                  <button type="button" className="orf-drive-copy-link" onClick={() => onCopyResourceLink(node)}>
                    <Link2 className="h-4 w-4" />
                    复制链接
                  </button>
                )}
                {imagePreviewUrl ? (
                  <ImageCopyButton
                    className="orf-drive-copy-link"
                    fallbackMimeType={file.mimeType}
                    showLabel
                    sourceUrl={imagePreviewUrl}
                  />
                ) : null}
                <a className="orf-drive-download-link" href={file.downloadUrl}>
                  <Download className="h-4 w-4" />
                  下载
                </a>
              </div>
              <DriveFilePreviewSurface file={file} textPreview={textPreview} textPreviewLoading={textPreviewLoading} />
            </div>
          ) : (
            <div className="orf-drive-preview-empty">文件不可用</div>
          )}
          <DriveDetailsInspector
            canWrite={canWrite}
            contextOptions={contextOptions}
            details={details}
            loading={detailsLoading}
            node={node}
            onAddContext={onAddContext}
            onRemoveContext={onRemoveContext}
            onRestoreNode={onRestoreNode}
            onRestoreVersion={onRestoreVersion}
          />
        </div>
      )}
    </section>
  );
}
