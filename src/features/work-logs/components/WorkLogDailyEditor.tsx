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
import type { MutableRefObject } from "react";
import { DatePicker } from "../../../components/DatePicker";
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
  workLogBodyMarkdownHasUserContent,
  workLogBodyMarkdownUserContent,
  workLogDraftPatchFromClassificationSelect,
  workLogEditorDraftPreservesExistingClassification,
  workLogStatusUpdateTemplateMarkdown,
  workLogSuggestionLabel,
  type WorkLogClassificationChoice,
  type WorkLogEditorDraft,
  type WorkLogEditorDraftPatch,
} from "../workLogEditorModel";
import { WorkLogDayHistoryPanel } from "./WorkLogDayHistoryPanel";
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
  objectivesError: string;
  objectivesLoading: boolean;
  onChangeDate: (date: string) => void;
  onChangeView: (view: WorkLogViewMode) => void;
  onComment: (entry: WorkLogEntry) => void;
  onRefreshObjectives: () => void;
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
  objectivesError,
  objectivesLoading,
  onChangeDate,
  onChangeView,
  onComment,
  onRefreshObjectives,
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
    objectivesError,
    onChangeDate,
    onChangeView,
    onRefreshObjectives,
    onRefreshSummaries,
    refreshWorkLogReminderState,
    systemBroadcasts,
    viewDate,
  });

  return (
    <div className="work-logs-today-main">
      <Card className="work-logs-panel work-logs-editor-panel">
        <div className="work-logs-panel-heading">
          <div>
            <h2>我的日志</h2>
            <p>{currentUser?.name ? `${currentUser.name} · ${viewDate}` : viewDate}</p>
          </div>
          <div className="work-logs-editor-heading-actions">
            {editor.canManageWorkLogCategories && classificationSuggestionEnabled && (
              <WorkLogClassificationSuggestionSlot
                categories={categories}
                disabled={editor.saving}
                draft={editor.editorDraft}
                loading={editor.classificationSuggestionLoading}
                onApply={editor.applyClassificationSuggestion}
                suggestion={editor.classificationSuggestion}
              />
            )}
            {editor.editorDraft.editingEntryId && (
              <Button
                variant="secondary"
                onClick={editor.startNewEntry}
                disabled={!editor.canWrite || editor.saving}
              >
                <Plus className="h-4 w-4" />
                新日志
              </Button>
            )}
          </div>
        </div>

        {editor.combinedError && <div className="work-logs-error">{editor.combinedError}</div>}
        {editor.draftValidation && (
          <div className="work-logs-error">{editor.draftValidation}</div>
        )}

        {!editor.canWrite ? (
          <div className="work-logs-empty">
            <NotebookPen className="h-6 w-6" />
            <span>当前账号不能填写个人工作日志</span>
          </div>
        ) : !editor.editorSession ? (
          <div className="work-logs-loading">
            <Loader2 className="h-5 w-5 animate-spin" />
            加载中
          </div>
        ) : (
          <>
            <div className="work-logs-draft-list">
              <WorkLogEditorCard
                category={editor.selectedCategory}
                classificationOptions={editor.classificationOptions}
                currentUserId={currentUser?.id ?? ""}
                disabled={editor.saving}
                draft={editor.editorDraft}
                editingEntry={editor.editingEntry}
                key={editor.editorSession.revision}
                onChange={editor.updateEditorDraft}
                onWorkDateChange={editor.changeEditorWorkDate}
                workDate={editor.editorWorkDate}
              />
            </div>

            <div className="work-logs-editor-actions">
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
              <Button
                onClick={() => void editor.saveEntry()}
                disabled={editor.saveDisabled}
              >
                {editor.saving ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4" />
                )}
                {editor.editorDraft.editingEntryId ? "更新日志" : "提交日志"}
              </Button>
            </div>
            {editor.saveDisabledReason && !editor.draftValidation && (
              <div className="work-logs-editor-save-hint">{editor.saveDisabledReason}</div>
            )}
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
        loading={dayLoading || objectivesLoading}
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
  onWorkDateChange,
  workDate,
}: {
  category?: WorkLogCategoryOption;
  classificationOptions: WorkLogClassificationChoice[];
  currentUserId: string;
  disabled: boolean;
  draft: WorkLogEditorDraft;
  editingEntry: WorkLogEntry | null;
  onChange: (patch: WorkLogEditorDraftPatch) => void;
  onWorkDateChange: (date: string) => void;
  workDate: string;
}) {
  const classificationValue = classificationSelectValueFromDraft(draft);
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
      {draft.objectiveTitleSnapshot && draft.classificationKind === "objective" && (
        <div className="work-logs-snapshot-note">
          历史目标：{draft.objectiveTitleSnapshot}
        </div>
      )}
      {draft.categoryNameSnapshot && !category && draft.classificationKind === "category" && (
        <div className="work-logs-snapshot-note">
          历史分类：{draft.categoryNameSnapshot}
        </div>
      )}
      <WorkLogBodyMarkdownEditor
        currentUserId={currentUserId}
        disabled={disabled}
        onChange={(bodyMarkdown) => onChange({ bodyMarkdown })}
        value={draft.bodyMarkdown}
      />
    </section>
  );
}

function WorkLogBodyMarkdownEditor({
  currentUserId,
  disabled,
  onChange,
  value,
}: {
  currentUserId: string;
  disabled: boolean;
  onChange: (bodyMarkdown: string) => void;
  value: string;
}) {
  const canApplyTemplate = value !== workLogStatusUpdateTemplateMarkdown;

  return (
    <OrfRichTextEditor
      autoGrow
      className="work-logs-editor"
      currentUserId={currentUserId}
      disabled={disabled}
      idleHint="Markdown"
      mentionableUsers={[]}
      onChange={onChange}
      placeholder="用 Markdown 记录当前目标、状态说明、风险阻塞和下一步"
      footer={
        <button
          type="button"
          className="work-logs-editor-template-action"
          disabled={disabled || !canApplyTemplate}
          onClick={() => onChange(workLogStatusUpdateTemplateMarkdown)}
          title={canApplyTemplate ? "把正文替换为预设模板" : "模板已应用"}
        >
          <FileText className="h-3.5 w-3.5" />
          应用模板
        </button>
      }
      submitOnEnter={false}
      value={value}
    />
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
  const hasContent =
    workLogBodyMarkdownUserContent(draft.bodyMarkdown).length >= 8 &&
    workLogBodyMarkdownHasUserContent(draft.bodyMarkdown);
  const label =
    suggestion && !suggestionMatchesWorkLogDraft(suggestion, draft)
      ? workLogSuggestionLabel(suggestion, { categories, objectives: [] })
      : "";
  if (loading) {
    return (
      <div className="work-logs-ai-suggestion-slot" data-state="loading" aria-live="polite">
        <span className="work-logs-ai-suggestion-icon" aria-hidden="true">
          <Loader2 className="h-4 w-4 animate-spin" />
        </span>
        <div>
          <span>智能分析中</span>
          <small>正在匹配分类</small>
        </div>
      </div>
    );
  }
  if (!label || !suggestion) {
    return (
      <div
        className="work-logs-ai-suggestion-slot"
        data-state={hasContent ? "ready" : "idle"}
        aria-live="polite"
      >
        <span className="work-logs-ai-suggestion-icon" aria-hidden="true">
          <Sparkles className="h-4 w-4" />
        </span>
        <div>
          <span>智能分析</span>
          <small>{hasContent ? "等待新的匹配结果" : "输入后自动建议"}</small>
        </div>
      </div>
    );
  }

  return (
    <div
      className="work-logs-ai-suggestion-slot"
      data-state="suggested"
      aria-live="polite"
      title={suggestion.reason ?? undefined}
    >
      <span className="work-logs-ai-suggestion-icon" aria-hidden="true">
        <Sparkles className="h-4 w-4" />
      </span>
      <div>
        <span>AI 建议</span>
        <strong>{label}</strong>
      </div>
      <button disabled={disabled} type="button" onClick={() => onApply(suggestion)}>
        采用
      </button>
    </div>
  );
}
