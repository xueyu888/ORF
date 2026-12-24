import { Loader2, RotateCcw, Unlink } from "lucide-react";
import { Button } from "../../../components/ui";
import type { DriveNode, DriveNodeDetails } from "../../../types/orf";
import {
  formatDriveDateTime as formatDateTime,
  formatDriveFileSize as formatFileSize,
} from "../drivePresentation";
import { contextTypeLabel, type DriveContextOption } from "./driveBrowserTypes";
import { DriveVersionAndActivity } from "./DriveVersionAndActivity";

export function DriveDetailsInspector({
  canWrite,
  contextOptions,
  details,
  loading,
  node,
  onAddContext,
  onRemoveContext,
  onRestoreNode,
  onRestoreVersion,
}: {
  canWrite: boolean;
  contextOptions: DriveContextOption[];
  details: DriveNodeDetails | null;
  loading: boolean;
  node: DriveNode | null;
  onAddContext?: (contextKey: string) => void;
  onRemoveContext?: (linkId: string) => void;
  onRestoreNode?: () => void;
  onRestoreVersion?: (versionId: string) => void;
}) {
  if (loading) {
    if (details) {
      return (
        <DriveDetailsContent
          canWrite={canWrite}
          contextOptions={contextOptions}
          details={details}
          onAddContext={onAddContext}
          onRemoveContext={onRemoveContext}
          onRestoreNode={onRestoreNode}
          onRestoreVersion={onRestoreVersion}
        />
      );
    }
    return <DriveDetailsLoading canWrite={canWrite} node={node} onRestoreNode={onRestoreNode} />;
  }
  if (!details) return null;
  return (
    <DriveDetailsContent
      canWrite={canWrite}
      contextOptions={contextOptions}
      details={details}
      onAddContext={onAddContext}
      onRemoveContext={onRemoveContext}
      onRestoreNode={onRestoreNode}
      onRestoreVersion={onRestoreVersion}
    />
  );
}

function DriveDetailsLoading({
  canWrite,
  node,
  onRestoreNode,
}: {
  canWrite: boolean;
  node: DriveNode | null;
  onRestoreNode?: () => void;
}) {
  const file = node?.file ?? null;
  return (
    <div className="orf-drive-details" aria-busy="true">
      <div className="orf-drive-detail-sync" role="status">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>正在同步版本、活动和工作上下文</span>
      </div>

      <div className="orf-drive-detail-section">
        <div className="orf-drive-detail-heading">
          <h3>详情</h3>
          {node?.deletedAt && <span>可恢复</span>}
        </div>
        <p>{node?.name ?? "正在同步详情"}</p>
        {node ? (
          <dl>
            <div><dt>类型</dt><dd>{node.type === "folder" ? "文件夹" : file?.mimeType ?? "文件"}</dd></div>
            {file && <div><dt>大小</dt><dd>{formatFileSize(file.fileSize)}</dd></div>}
            <div><dt>创建</dt><dd>{formatDateTime(node.createdAt)}</dd></div>
            <div><dt>更新</dt><dd>{formatDateTime(node.updatedAt)}</dd></div>
            {node.deletedAt && <div><dt>删除</dt><dd>{formatDateTime(node.deletedAt)}</dd></div>}
          </dl>
        ) : null}
        {node?.deletedAt && canWrite && onRestoreNode && (
          <Button className="orf-drive-restore-callout" size="sm" variant="secondary" onClick={onRestoreNode}>
            <RotateCcw className="h-3.5 w-3.5" />
            恢复此{node.type === "folder" ? "文件夹" : "文件"}
          </Button>
        )}
      </div>

      <div className="orf-drive-detail-section">
        <h3>工作上下文</h3>
        <div className="orf-drive-detail-skeleton" />
      </div>

      <div className="orf-drive-detail-section">
        <h3>活动</h3>
        <div className="orf-drive-detail-skeleton" />
      </div>
    </div>
  );
}

function DriveDetailsContent({
  canWrite,
  contextOptions,
  details,
  onAddContext,
  onRemoveContext,
  onRestoreNode,
  onRestoreVersion,
}: {
  canWrite: boolean;
  contextOptions: DriveContextOption[];
  details: DriveNodeDetails;
  onAddContext?: (contextKey: string) => void;
  onRemoveContext?: (linkId: string) => void;
  onRestoreNode?: () => void;
  onRestoreVersion?: (versionId: string) => void;
}) {
  const node = details.node;
  return (
    <div className="orf-drive-details" data-deleted={node.deletedAt ? "true" : "false"}>
      <div className="orf-drive-detail-section">
        <div className="orf-drive-detail-heading">
          <h3>详情</h3>
          {node.deletedAt && <span>可恢复</span>}
        </div>
        <p>{details.path.map((item) => item.name).join(" / ")}</p>
        <dl>
          <div><dt>类型</dt><dd>{node.type === "folder" ? "文件夹" : node.file?.mimeType ?? "文件"}</dd></div>
          {node.file && <div><dt>大小</dt><dd>{formatFileSize(node.file.fileSize)}</dd></div>}
          <div><dt>创建</dt><dd>{formatDateTime(node.createdAt)}</dd></div>
          <div><dt>更新</dt><dd>{formatDateTime(node.updatedAt)}</dd></div>
          {node.deletedAt && <div><dt>删除</dt><dd>{formatDateTime(node.deletedAt)}</dd></div>}
        </dl>
        {node.deletedAt && canWrite && onRestoreNode && (
          <Button className="orf-drive-restore-callout" size="sm" variant="secondary" onClick={onRestoreNode}>
            <RotateCcw className="h-3.5 w-3.5" />
            恢复此{node.type === "folder" ? "文件夹" : "文件"}
          </Button>
        )}
      </div>

      <div className="orf-drive-detail-section">
        <div className="orf-drive-detail-heading">
          <h3>工作上下文</h3>
          <span>{details.contextLinks.length} 个关联</span>
        </div>
        {details.contextLinks.length > 0 ? (
          <div className="orf-drive-context-list">
            {details.contextLinks.map((link) => (
              <span key={link.id} className="orf-drive-context-item" data-context-type={link.contextType}>
                <strong>{contextTypeLabel(link.contextType)}</strong>
                <em>{link.contextTitle}</em>
                {canWrite && onRemoveContext && (
                  <button type="button" aria-label="移除上下文" onClick={() => onRemoveContext(link.id)}>
                    <Unlink className="h-3.5 w-3.5" />
                  </button>
                )}
              </span>
            ))}
          </div>
        ) : (
          <p>未关联工作对象</p>
        )}
        {canWrite && onAddContext && contextOptions.length > 0 && (
          <select defaultValue="" onChange={(event) => {
            const value = event.currentTarget.value;
            event.currentTarget.value = "";
            if (value) onAddContext(value);
          }}>
            <option value="">关联工作对象</option>
            {contextOptions.map((option) => (
              <option key={`${option.type}:${option.id}`} value={`${option.type}:${option.id}`}>
                {contextTypeLabel(option.type)} · {option.title}
              </option>
            ))}
          </select>
        )}
      </div>

      <DriveVersionAndActivity
        activity={details.activity}
        canWrite={canWrite}
        onRestoreVersion={onRestoreVersion}
        versions={details.versions}
      />
    </div>
  );
}
