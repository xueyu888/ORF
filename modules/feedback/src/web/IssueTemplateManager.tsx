import { Pencil, Plus, RotateCcw, Settings2, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  feedbackPriorityLabel, feedbackPriorityValues, feedbackTemplateInputSchema, teamFeedbackCauseOptions,
  type FeedbackTemplate, type FeedbackWebProject,
} from "../contracts";
import { apiJson, FeedbackWebApiError } from "./api";
import { IssueChoices, IssuePicker } from "./IssueProperties";
import { useFeedbackWebHost } from "./runtime";

const path = "/api/issues/templates";
const url = (template: FeedbackTemplate) => `${path}/${encodeURIComponent(template.id)}`;
type TemplateList = { templates: FeedbackTemplate[] };
type Panel =
  | { view: "choose" | "manage" }
  | { view: "edit"; template?: FeedbackTemplate; priority: string; projectId: string }
  | { view: "delete"; template: FeedbackTemplate }
  | { view: "confirm"; template: FeedbackTemplate };

export function IssueTemplateManager({ anchor, hasContent, onApply, onClose }: {
  anchor: HTMLElement;
  hasContent: boolean;
  onApply: (template: FeedbackTemplate, mode: "replace" | "append") => void;
  onClose: () => void;
}) {
  const host = useFeedbackWebHost();
  const { Dialog, ProjectMark, SelectMenu } = host.components;
  const { currentUser, projects } = host.useSession();
  const [panel, setPanel] = useState<Panel>({ view: "choose" });
  const [items, setItems] = useState<FeedbackTemplate[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const admin = currentUser?.role === "admin";
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void apiJson<TemplateList>(path, { signal: controller.signal }).then(({ templates }) => {
      if (!controller.signal.aborted) setItems(templates);
    }).catch(() => {
      if (!controller.signal.aborted) setError("无法加载模板");
    });
    return () => controller.abort();
  }, [reload]);

  function choose(template: FeedbackTemplate) {
    if (hasContent) setPanel({ view: "confirm", template });
    else onApply(template, "replace");
  }

  async function mutate(target: string, method: string, body?: string) {
    if (!admin || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await apiJson<TemplateList | { template: FeedbackTemplate } | { ok: true }>(target, { method, body });
      if ("templates" in result) setItems(result.templates);
      else {
        setItems(undefined);
        setReload(n => n + 1);
      }
      setPanel({ view: "manage" });
    } catch (reason) {
      setError(reason instanceof FeedbackWebApiError ? reason.message : "无法保存更改，请重试");
    } finally {
      setBusy(false);
    }
  }

  function edit(template?: FeedbackTemplate) {
    setError("");
    setPanel({ view: "edit", template, priority: template?.defaultPriority ?? "", projectId: template?.defaultProjectId ?? "" });
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (panel.view !== "edit") return;
    const data = new FormData(event.currentTarget);
    const input = feedbackTemplateInputSchema.safeParse({
      name: data.get("name"), descriptionTemplate: data.get("descriptionTemplate"), defaultTitlePrefix: data.get("defaultTitlePrefix"),
      defaultPriority: panel.priority || null, defaultProjectId: panel.projectId || null,
      defaultLabels: data.getAll("defaultLabels"), sortOrder: Number(data.get("sortOrder")),
    });
    if (!input.success) return setError("请检查模板名称和排序值");
    const { template } = panel;
    void mutate(template ? url(template) : path, template ? "PATCH" : "POST", JSON.stringify(input.data));
  }

  const status = error ? <div role="alert">{error}
    {!items && <button type="button" className="issue-control" onClick={() => setReload(n => n + 1)}>重试</button>}
  </div> : !items ? <small>正在加载模板…</small> : !items.length && <small>团队暂无模板</small>;
  if (panel.view === "confirm") {
    const { template } = panel;
    return <Dialog open title={`套用「${template.name}」`} size="lg" subtitle="" bodyClassName="issue-templates" onClose={onClose}
      footer={<div className="issue-template-actions">
        <button type="button" className="issue-control" onClick={onClose}>取消</button>
        <button type="button" className="issue-control" onClick={() => onApply(template, "append")}>追加正文</button>
        <button type="button" className="issue-control issue-primary" onClick={() => onApply(template, "replace")}>替换</button>
      </div>}>
      <p>替换会覆盖当前标题和描述，并套用模板中已设置的属性。追加正文只会在描述末尾添加内容。两种方式都会保留附件。</p>
      <TemplateSummary template={template} projects={projects} />
      <pre>{template.descriptionTemplate || "（无正文）"}</pre>
    </Dialog>;
  }

  if (panel.view === "choose" || !admin) {
    return <IssuePicker title="问题模板" align="start" anchor={anchor} onClose={onClose}>
      {status}
      {items && items.length > 0 && <IssueChoices searchable options={items.map(template => ({
        label: template.name, value: template.id,
        hint: template.defaultPriority ? feedbackPriorityLabel[template.defaultPriority] : undefined,
        icon: template.defaultProjectId ? <ProjectMark id={template.defaultProjectId} size={12} /> : undefined,
      }))} onPick={id => choose(items.find(item => item.id === id)!)} />}
      {admin && <button type="button" onClick={() => setPanel({ view: "manage" })}><Settings2 size={14} />管理模板</button>}
    </IssuePicker>;
  }

  const editing = panel.view === "edit";
  const template = editing ? panel.template : undefined;
  function back() {
    if (busy) return;
    setError("");
    setPanel({ view: editing ? "manage" : "choose" });
  }
  if (panel.view === "delete") {
    const item = panel.template;
    const cancel = () => {
      if (busy) return;
      setError("");
      setPanel({ view: "manage" });
    };
    return <Dialog open size="lg" title="删除团队模板" subtitle="" bodyClassName="issue-templates" onClose={cancel}
      footer={<div className="issue-template-actions">
        <button type="button" className="issue-control" disabled={busy} onClick={cancel}>取消</button>
        <button type="button" className="issue-control issue-primary" disabled={busy}
          onClick={() => void mutate(url(item), "DELETE")}>确认删除</button>
      </div>}>
      删除「{item.name}」后，团队成员将无法再套用这个模板。已有问题不受影响。
      {error && <div role="alert">{error}</div>}
    </Dialog>;
  }
  return <Dialog open size="lg" title={editing ? template ? "编辑模板" : "新建模板" : "管理模板"} subtitle=""
    bodyClassName="issue-templates" onClose={back} closeOnBackdropClick={!editing}>
    {editing ? <form onSubmit={save}>
      <fieldset className="issue-template-fields" disabled={busy}>
        <label>模板名称<input name="name" required autoFocus defaultValue={template?.name} /></label>
        <label>排序值（小值优先）<input type="number" name="sortOrder" required step={1}
          defaultValue={template?.sortOrder ?? (items?.length ?? 0)} /></label>
        <label className="issue-template-wide">标题前缀<input name="defaultTitlePrefix" defaultValue={template?.defaultTitlePrefix} /></label>
        <label className="issue-template-wide">描述模板<textarea name="descriptionTemplate" rows={6} placeholder="可使用 Markdown"
          defaultValue={template?.descriptionTemplate} /></label>
        <div className="issue-template-select">默认优先级
          <SelectMenu ariaLabel="默认优先级" value={panel.priority} onChange={priority => setPanel({ ...panel, priority })}
            options={[{ value: "", label: "不修改" }, ...feedbackPriorityValues.map(value => ({ value, label: feedbackPriorityLabel[value] }))]} />
        </div>
        <div className="issue-template-select">默认项目
          <SelectMenu ariaLabel="默认项目" searchable value={panel.projectId} onChange={projectId => setPanel({ ...panel, projectId })}
            options={[{ value: "", label: "不修改" }, ...projects.map(project => ({ value: project.id, label: project.name }))]} />
        </div>
        <div className="issue-template-wide">默认标签
          <div className="issue-template-labels">
            {[...new Set([...teamFeedbackCauseOptions(), ...template?.defaultLabels ?? []])].map(label =>
              <label key={label}><input name="defaultLabels" type="checkbox" value={label}
                defaultChecked={template?.defaultLabels.includes(label)} />{label}</label>)}
          </div>
        </div>
        {error && <div role="alert" className="issue-template-wide">{error}</div>}
        <div className="issue-template-wide issue-template-actions">
          <button type="button" className="issue-control" onClick={back}>取消</button>
          <button className="issue-control issue-primary" type="submit">保存模板</button>
        </div>
      </fieldset>
    </form> : <>
      <div className="issue-template-actions">
        <button type="button" className="issue-control" disabled={busy} title="只补齐缺少的同名模板，保留已有内容"
          onClick={() => void mutate(`${path}/restore`, "POST")}><RotateCcw size={14} />恢复推荐模板</button>
        <button type="button" className="issue-control issue-primary" disabled={busy}
          onClick={() => edit()}><Plus size={14} />新建模板</button>
      </div>
      {status}
      {items?.map(item => <div className="issue-template-row" key={item.id}>
        <div><strong>{item.name}</strong><TemplateSummary template={item} projects={projects} /></div>
        <button type="button" className="issue-control" disabled={busy} aria-label={`编辑 ${item.name}`}
          onClick={() => edit(item)}><Pencil size={15} /></button>
        <button type="button" className="issue-control" disabled={busy} aria-label={`删除 ${item.name}`}
          onClick={() => { setError(""); setPanel({ view: "delete", template: item }); }}><Trash2 size={15} /></button>
      </div>)}
    </>}
  </Dialog>;
}

function TemplateSummary({ template, projects }: { template: FeedbackTemplate; projects: readonly FeedbackWebProject[] }) {
  return <small>{[template.defaultTitlePrefix, template.defaultPriority && feedbackPriorityLabel[template.defaultPriority],
    projects.find(project => project.id === template.defaultProjectId)?.name, ...template.defaultLabels].filter(Boolean).join(" · ")}</small>;
}
