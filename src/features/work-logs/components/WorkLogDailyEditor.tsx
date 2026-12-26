import {
  CalendarDays,
  FileText,
  Loader2,
  NotebookPen,
  Plus,
  Save,
  Sparkles,
  Tags,
  Target,
} from "lucide-react";
import type { MutableRefObject, ReactNode } from "react";
import { DatePicker } from "../../../components/DatePicker";
import { EmptyState } from "../../../components/primitives";
import { SelectMenu } from "../../../components/SelectMenu";
import { Button, Card } from "../../../components/ui";
import type {
  CommentThread,
  OrfUser,
  WorkLogCategoryOption,
  WorkLogClassificationSuggestion,
  WorkLogEntry,
} from "../../../types/orf";
import type { SystemBroadcast } from "../../../types/realtime";
import { OrfRichTextEditor } from "../../rich-text/OrfRichTextEditor";
import {
  classificationSelectValueFromDraft,
  suggestionMatchesWorkLogDraft,
  workLogDraftPatchFromClassificationSelect,
  workLogEditorDraftHasContent,
  workLogEditorDraftPreservesExistingClassification,
  workLogStatusUpdateTemplateMarkdown,
  workLogSuggestionLabel,
  type WorkLogClassificationChoice,
  type WorkLogEditorDraft,
  type WorkLogEditorDraftPatch,
} from "../workLogEditorModel";
import { WorkLogDayHistoryPanel } from "./WorkLogDayHistoryPanel";
import { WorkLogIssuePicker } from "./WorkLogIssuePicker";
import type { WorkLogViewMode } from "./shared";
import { useWorkLogDailyEditor } from "./useWorkLogDailyEditor";

export type WorkLogDailyEditorProps = {
  categories: WorkLogCategoryOption[];
  classificationSuggestionEnabled: boolean;
  commentThreads: readonly CommentThread[];
  currentUser: OrfUser | null;
  dayError: string;
  dayLoading: boolean;
  dismissSystemBroadcast: (id: string) => void;
  entries: WorkLogEntry[];
  flushDraftRef: MutableRefObject<(() => void) | null>;
  linkedEntryId: string | null;
  notify: (message: string) => void;
  optionsError: string;
  onChangeDate: (date: string) => void;
  onChangeView: (view: WorkLogViewMode) => void;
  onComment: (entry: WorkLogEntry) => void;
  onRefreshOptions: () => void;
  onRefreshSummaries: () => void;
  refreshWorkLogReminderState: () => Promise<void>;
  systemBroadcasts: readonly SystemBroadcast[];
  viewDate: string;
};

export function WorkLogDailyEditor({
  categories,
  classificationSuggestionEnabled,
  commentThreads,
  currentUser,
  dayError,
  dayLoading,
  dismissSystemBroadcast,
  entries,
  flushDraftRef,
  linkedEntryId,
  notify,
  optionsError,
  onChangeDate,
  onChangeView,
  onComment,
  onRefreshOptions,
  onRefreshSummaries,
  refreshWorkLogReminderState,
  systemBroadcasts,
  viewDate,
}: WorkLogDailyEditorProps) {
  const editor = useWorkLogDailyEditor({
    categories,
    classificationSuggestionEnabled,
    currentUser,
    dayError,
    dismissSystemBroadcast,
    entries,
    flushDraftRef,
    notify,
    optionsError,
    onChangeDate,
    onChangeView,
    onRefreshOptions,
    onRefreshSummaries,
    refreshWorkLogReminderState,
    systemBroadcasts,
    viewDate,
  });

  const submit = () => void editor.saveEntry();

  return (
    <div className="work-logs-today-main">
      <Card className="work-logs-panel work-logs-editor-panel">
        <div className="work-logs-panel-heading">
          <div>
            <h2>我的日志</h2>
            <p>{currentUser?.name ? `${currentUser.name} · ${editor.editorWorkDate}` : editor.editorWorkDate}</p>
          </div>
          {editor.editorDraft.editingEntryId ? (
            <Button
              variant="secondary"
              onClick={editor.startNewEntry}
              disabled={!editor.canWrite || editor.saving}
            >
              <Plus className="h-4 w-4" />
              新日志
            </Button>
          ) : workLogEditorDraftHasContent(editor.editorDraft) && (
            <span className="work-logs-draft-status">草稿 · 尚未提交</span>
          )}
        </div>

        {editor.combinedError && <div className="work-logs-error">{editor.combinedError}</div>}
        {editor.draftValidation && (
          <div className="work-logs-error">{editor.draftValidation}</div>
        )}

        {!editor.canWrite ? (
          <EmptyState compact icon={<NotebookPen className="h-6 w-6" />} title="当前账号不能填写个人工作日志" />
        ) : !editor.editorSession ? (
          <div className="work-logs-loading">
            <Loader2 className="h-5 w-5 animate-spin" />
            加载中
          </div>
        ) : (
          <>
            <WorkLogEditorCard
              category={editor.selectedCategory}
              classificationOptions={editor.classificationOptions}
              currentUserId={currentUser?.id ?? ""}
              disabled={editor.saving}
              draft={editor.editorDraft}
              editingEntry={editor.editingEntry}
              key={editor.editorSession.revision}
              onChange={editor.updateEditorDraft}
              onSubmitRequest={submit}
              onWorkDateChange={editor.changeEditorWorkDate}
              workDate={editor.editorWorkDate}
              suggestion={editor.canManageWorkLogCategories && classificationSuggestionEnabled && (
                <WorkLogClassificationSuggestionSlot
                  categories={categories}
                  disabled={editor.saving}
                  draft={editor.editorDraft}
                  loading={editor.classificationSuggestionLoading}
                  onApply={editor.applyClassificationSuggestion}
                  suggestion={editor.classificationSuggestion}
                />
              )}
            />

            <div className="work-logs-editor-actions">
              <span className="work-logs-editor-save-hint">
                {!editor.draftValidation && editor.saveDisabledReason}
              </span>
              <Button
                variant="ghost"
                onClick={editor.resetEditorDraft}
                disabled={
                  (!editor.hasChanges && !editor.editorDraft.editingEntryId) || editor.saving
                }
              >
                {editor.editorDraft.editingEntryId
                  ? editor.hasChanges
                    ? "取消编辑"
                    : "完成编辑"
                  : "清空"}
              </Button>
              <kbd>{typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} + Enter</kbd>
              <Button onClick={submit} disabled={editor.saveDisabled} loading={editor.saving}>
                {!editor.saving && <Save className="h-4 w-4" />}
                {editor.editorDraft.editingEntryId ? "更新日志" : "提交日志"}
              </Button>
            </div>
          </>
        )}
      </Card>

      <WorkLogDayHistoryPanel
        canEditResources={Boolean(currentUser)}
        commentThreads={commentThreads}
        currentEditingEntryId={editor.editorDraft.editingEntryId}
        deletingEntryId={editor.deletingEntryId}
        entries={entries}
        linkedEntryId={linkedEntryId}
        loading={dayLoading}
        notify={notify}
        onComment={onComment}
        onDelete={editor.deleteEntry}
        onEdit={editor.editExistingEntry}
        onResourceChanged={editor.refreshWorkLogResources}
        resourceRevision={editor.workLogResourceRevision}
        saving={editor.saving}
      />
    </div>
  );
}

function WorkLogEditorCard({
  category,
  classificationOptions,
  currentUserId,
  disabled,
  draft,
  editingEntry,
  onChange,
  onSubmitRequest,
  onWorkDateChange,
  suggestion,
  workDate,
}: {
  category?: WorkLogCategoryOption;
  classificationOptions: WorkLogClassificationChoice[];
  currentUserId: string;
  disabled: boolean;
  draft: WorkLogEditorDraft;
  editingEntry: WorkLogEntry | null;
  onChange: (patch: WorkLogEditorDraftPatch) => void;
  onSubmitRequest: () => void;
  onWorkDateChange: (date: string) => void;
  suggestion: ReactNode;
  workDate: string;
}) {
  const classificationValue = classificationSelectValueFromDraft(draft);
  const canApplyTemplate = draft.bodyMarkdown !== workLogStatusUpdateTemplateMarkdown;
  return (
    <section className="work-logs-draft-entry">
      {draft.editingEntryId && (
        <div className="work-logs-entry-date-control">
          <div className="work-logs-entry-date-label">
            <CalendarDays className="h-4 w-4" />
            <div>
              <span>填写日期</span>
              <small>可把这条日志移到其他日期</small>
            </div>
          </div>
          <DatePicker
            ariaLabel="选择移动日期"
            disabled={disabled}
            onChange={onWorkDateChange}
            value={workDate}
          >
            <CalendarDays className="h-4 w-4" />
            <span>{workDate}</span>
          </DatePicker>
        </div>
      )}
      <WorkLogIssuePicker
        key={`${currentUserId}:${workDate}`}
        date={workDate} disabled={disabled}
        selectedId={draft.issueId || ""}
        entry={editingEntry}
        onChange={(issueId) => onChange({ issueId })}
      />
      <div className="work-logs-draft-entry-header">
        <SelectMenu
          ariaLabel="日志归类"
          className="work-logs-category-select"
          disabled={disabled}
          leadingIcon={
            draft.classificationKind === "category" ? (
              <Tags className="h-4 w-4" />
            ) : draft.classificationKind === "objective" ? (
              <Target className="h-4 w-4" />
            ) : (
              <NotebookPen className="h-4 w-4" />
            )
          }
          onChange={(value) => onChange(workLogDraftPatchFromClassificationSelect(value))}
          options={classificationOptions}
          placeholder="未归类"
          searchable
          searchPlaceholder="搜索分类"
          value={classificationValue}
          variant="filter"
        />
        {suggestion}
        {editingEntry && (
          <span className="work-logs-editing-badge">编辑中</span>
        )}
      </div>
      {draft.classificationKind === "category" && !draft.categoryId && !workLogEditorDraftPreservesExistingClassification(draft) && (
        <div className="work-logs-category-create-row">
          <Tags className="h-4 w-4" />
          <input
            aria-label="新建日志分类名称"
            disabled={disabled}
            maxLength={48}
            onChange={(event) => onChange({ categoryName: event.target.value })}
            placeholder="输入新分类名称"
            value={draft.categoryName}
          />
        </div>
      )}
      {draft.objectiveTitleSnapshot && draft.editingEntryId && (
        <div className="work-logs-snapshot-note">
          历史目标：{draft.objectiveTitleSnapshot}
          {editingEntry?.remainingEstimatePercent != null && ` · 历史剩余 ${editingEntry.remainingEstimatePercent}%`}
        </div>
      )}
      {draft.categoryNameSnapshot && !category && draft.classificationKind === "category" && (
        <div className="work-logs-snapshot-note">
          历史分类：{draft.categoryNameSnapshot}
        </div>
      )}
      <OrfRichTextEditor
        autoGrow
        className="work-logs-editor"
        currentUserId={currentUserId}
        disabled={disabled}
        idleHint="Markdown"
        mentionableUsers={[]}
        onChange={(bodyMarkdown) => onChange({ bodyMarkdown })}
        onSubmitRequest={onSubmitRequest}
        placeholder="写下这一天完成了什么"
        footer={
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={disabled || !canApplyTemplate}
            onClick={() => onChange({ bodyMarkdown: workLogStatusUpdateTemplateMarkdown })}
            title={canApplyTemplate ? "把正文替换为预设模板" : "模板已应用"}
          >
            <FileText className="h-3.5 w-3.5" />
            应用模板
          </Button>
        }
        submitOnEnter={false}
        value={draft.bodyMarkdown}
      />
    </section>
  );
}

function WorkLogClassificationSuggestionSlot({
  categories,
  disabled,
  draft,
  loading,
  onApply,
  suggestion,
}: {
  categories: WorkLogCategoryOption[];
  disabled: boolean;
  draft: WorkLogEditorDraft;
  loading: boolean;
  onApply: (suggestion: WorkLogClassificationSuggestion) => void;
  suggestion: WorkLogClassificationSuggestion | null;
}) {
  const label =
    suggestion && !suggestionMatchesWorkLogDraft(suggestion, draft)
      ? workLogSuggestionLabel(suggestion, { categories, objectives: [] })
      : "";
  return (
    <div className="work-logs-ai-suggestion-slot" aria-live="polite">
      {loading ? (
        <>
          <Loader2 className="h-4 w-4 animate-spin" />
          智能分析中
        </>
      ) : label && suggestion ? (
        <Button
          disabled={disabled}
          size="sm"
          type="button"
          variant="secondary"
          title={suggestion.reason || label}
          onClick={() => onApply(suggestion)}
        >
          <Sparkles className="h-4 w-4" />
          <span>{label}</span>
          采用
        </Button>
      ) : (
        <>
          <Sparkles className="h-4 w-4" />
          自动建议归类
        </>
      )}
    </div>
  );
}
