import { Activity, RotateCcw } from "lucide-react";
import type { DriveNodeDetails } from "../../../types/orf";
import {
  formatDriveDateTime as formatDateTime,
  formatDriveFileSize as formatFileSize,
} from "../drivePresentation";
import { eventActionLabel } from "./driveBrowserTypes";

export function DriveVersionAndActivity({
  activity,
  canWrite,
  onRestoreVersion,
  versions,
}: {
  activity: DriveNodeDetails["activity"];
  canWrite: boolean;
  onRestoreVersion?: (versionId: string) => void;
  versions: DriveNodeDetails["versions"];
}) {
  return (
    <>
      {versions.length > 0 && (
        <div className="orf-drive-detail-section">
          <div className="orf-drive-detail-heading">
            <h3>版本</h3>
            <span>{versions.length} 个快照</span>
          </div>
          <div className="orf-drive-version-list">
            {versions.map((version, index) => (
              <div key={version.id} className={index === 0 ? "is-current" : undefined}>
                <span>v{version.versionNumber}</span>
                <strong>{version.fileName}</strong>
                <small>{formatFileSize(version.fileSize)} · {formatDateTime(version.createdAt)}</small>
                {index === 0 && <em>当前</em>}
                {index > 0 && canWrite && onRestoreVersion && (
                  <button type="button" onClick={() => onRestoreVersion(version.id)}>
                    <RotateCcw className="h-3.5 w-3.5" />
                    恢复
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="orf-drive-detail-section">
        <div className="orf-drive-detail-heading">
          <h3>活动</h3>
          <span>{activity.length} 条</span>
        </div>
        {activity.length > 0 ? (
          <div className="orf-drive-activity-list">
            {activity.map((event) => (
              <div key={event.id}>
                <Activity className="h-3.5 w-3.5" />
                <span>{event.actorName ?? "系统"} {eventActionLabel(event.action)}</span>
                <small>{formatDateTime(event.createdAt)}</small>
              </div>
            ))}
          </div>
        ) : (
          <p>暂无活动</p>
        )}
      </div>
    </>
  );
}
