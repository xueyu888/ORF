import { attachmentPreviewKind } from "@orf/contracts/domain/attachmentPreviewKind";
import { orfRichTextImageAlt } from "@orf/rich-text/tokens";
import { orfSchema } from "@orf/rich-text/document";
import { Fragment, Slice, type Attrs, type Node } from "prosemirror-model";
import { closeHistory, isHistoryTransaction } from "prosemirror-history";
import { Plugin, TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import type { EditorView, NodeViewConstructor } from "prosemirror-view";
import type { AttachmentResource, EditorAttachments, EditorImagePreview, EditorMentions } from "@orf/rich-text/editor";

type Upload = { resource: AttachmentResource } & (
  | { state: "uploading"; fraction?: number }
  | { state: "failed"; error: string }
  | { state: "ready"; attachedId?: string }
);

function button(label: string, action: () => void) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = label;
  control.onclick = action;
  return control;
}

export function replaceWithAttachments(tr: Transaction, attrs: readonly Attrs[]) {
  const { $from, $to } = tr.selection;
  if ($from.parent.type.spec.code) throw new RangeError("代码块中不能插入附件");
  const inline = $from.parent.isTextblock && ($from.parent.type !== orfSchema.nodes.paragraph ||
    $from.node(-1).type === orfSchema.nodes.listItem);
  const type = inline ? orfSchema.nodes.attachmentInline : orfSchema.nodes.attachmentBlock;
  const nodes = attrs.map(value => type.create(value));
  if (!inline && $to.parentOffset === $to.parent.content.size) nodes.push(orfSchema.nodes.paragraph.create());
  return closeHistory(tr).replaceSelection(new Slice(Fragment.fromArray(nodes), 0, 0));
}

export function createEditorAssets(
  props: () => { mentions?: EditorMentions; attachments?: EditorAttachments },
  preview: (image: EditorImagePreview) => void,
  hint: (message: string) => void,
) {
  const uploads = new Map<string, Upload>();
  // A successful send can consume files while the author continues writing.
  // Undo and paste must not return those identities to the next draft.
  const released = new Set<string>();
  const attached = new Map<string, AttachmentResource>();
  const refreshers = new Set<() => void>();
  const refresh = () => refreshers.forEach((update) => update());

  const mention: NodeViewConstructor = (node) => {
    const dom = document.createElement("span");
    dom.className = "orf-editor-mention";
    const update = () => {
      const member = props().mentions?.usersById.get(node.attrs.userId);
      const label = "@" + (member?.name ?? node.attrs.label);
      if (dom.textContent !== label) dom.textContent = label;
      dom.title = member?.email || dom.textContent;
    };
    update();
    refreshers.add(update);
    return { dom, destroy: () => refreshers.delete(update) };
  };

  const attachment: NodeViewConstructor = (node, view, getPos) => {
    const { id, alt, kind } = node.attrs;
    const dom = document.createElement(node.isInline ? "span" : "figure");
    dom.className = "orf-editor-asset " + (node.isInline ? "is-inline" : "is-block");
    const remove = () => {
      const pos = getPos();
      if (pos === undefined || !view.editable) return;
      view.dispatch(closeHistory(view.state.tr).delete(pos, pos + node.nodeSize));
      view.focus();
    };
    const content = document.createElement("span");
    content.className = "orf-editor-asset-content";
    const status = document.createElement("span");
    status.className = "orf-editor-asset-status";
    status.setAttribute("role", "status");
    const tools = document.createElement("span");
    tools.className = "orf-editor-asset-tools";
    dom.append(content, status, tools);
    let previous: AttachmentResource | undefined;
    const update = () => {
      const upload = kind === "pending" ? uploads.get(id) : undefined;
      const resource = props().attachments?.resources.get(id) ?? upload?.resource ?? attached.get(id);
      dom.classList.toggle("is-failed", upload?.state === "failed");
      status.textContent = upload?.state === "failed" ? upload.error
        : upload?.state === "uploading" ? "上传中" + (upload.fraction == null ? "" : " " + Math.round(upload.fraction * 100) + "%")
        : resource ? "" : "附件不可用";
      if (previous === resource && content.hasChildNodes()) return;
      previous = resource;
      const removeButton = button(node.isInline ? "×" : "删除", remove);
      removeButton.setAttribute("aria-label", "删除附件");
      tools.replaceChildren(removeButton);
      const name = resource?.fileName || alt;
      const open = document.createElement(resource ? "a" : "span");
      open.title = name;
      open.textContent = name;
      content.replaceChildren(open);
      const image = resource && attachmentPreviewKind(resource) === "image";
      dom.classList.toggle("is-image", Boolean(image));
      if (!resource || !(open instanceof HTMLAnchorElement)) return;
      open.href = resource.url;
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      if (!image) {
        open.download = name;
        return;
      }
      const show = () => preview({
        alt, label: name, src: resource.url, downloadUrl: resource.url, mimeType: resource.mimeType,
        width: resource.width, height: resource.height,
      });
      open.onclick = (event) => { event.preventDefault(); show(); };
      if (!node.isInline) tools.prepend(button("预览", show));
      if (!node.isInline) {
        const img = document.createElement("img");
        img.alt = alt;
        img.src = resource.url;
        img.draggable = false;
        if (resource.width && resource.height) {
          img.style.aspectRatio = resource.width + " / " + resource.height;
          img.width = resource.width;
          img.height = resource.height;
        }
        open.replaceChildren(img);
      }
    };
    update();
    refreshers.add(update);
    return {
      dom,
      stopEvent: (event) => event.target instanceof Element && Boolean(event.target.closest("button, a")),
      destroy: () => refreshers.delete(update),
    };
  };

  // A history step can restore a pending node after its upload completed.
  // Reconcile identities only, never reinsert a removed node or move the cursor.
  function resolveUploads(state: EditorState) {
    const tr = state.tr;
    let removed = 0;
    state.doc.descendants((node: Node, pos) => {
      if (node.type !== orfSchema.nodes.attachmentBlock && node.type !== orfSchema.nodes.attachmentInline) return;
      const upload = node.attrs.kind === "pending" ? uploads.get(node.attrs.id) : undefined;
      const attachedId = upload?.state === "ready" ? upload.attachedId : undefined;
      const start = pos - removed;
      if (released.has(attachedId ?? node.attrs.id)) {
        tr.delete(start, start + node.nodeSize);
        removed += node.nodeSize;
      } else if (attachedId) {
        tr.setNodeAttribute(start, "kind", "attached").setNodeAttribute(start, "id", attachedId);
      }
    });
    return tr.docChanged ? tr.setMeta("addToHistory", false) : null;
  }

  function insert(view: EditorView, files: File[], range: { from: number; to: number } = view.state.selection) {
    const upload = props().attachments?.onUploadAttachment;
    if (!view.editable || !files.length) return;
    if (!upload) return hint("此处不支持上传附件");
    const tr = view.state.tr;
    if (range.from !== tr.selection.from || range.to !== tr.selection.to) {
      tr.setSelection(TextSelection.between(tr.doc.resolve(range.from), tr.doc.resolve(range.to)));
    }
    if (tr.selection.$from.parent.type.spec.code) return hint("代码块中不能插入附件");
    const items = files.map((file) => {
      const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
      const resource = { fileName: file.name, mimeType: file.type, url: URL.createObjectURL(file) };
      uploads.set(id, { state: "uploading", resource });
      return { id, file, resource, attrs: { kind: "pending", id, alt: orfRichTextImageAlt(file.name) } };
    });
    replaceWithAttachments(tr, items.map(item => item.attrs));
    view.dispatch(tr.scrollIntoView());
    for (const { id, file, resource } of items) {
      const progress = (fraction: number) => {
        if (uploads.get(id)?.state !== "uploading") return;
        uploads.set(id, { state: "uploading", resource, fraction });
        refresh();
      };
      const finish = async () => {
        try {
          const result = await upload(file, id, progress);
          if (view.isDestroyed) return;
          if (result.kind === "attached") attached.set(result.id, resource);
          uploads.set(id, { state: "ready", attachedId: result.kind === "attached" ? result.id : undefined, resource });
        } catch (error) {
          if (view.isDestroyed) return;
          uploads.set(id, { state: "failed", resource, error: error instanceof Error ? error.message : "上传失败" });
        }
        reconcile(view);
        refresh();
      };
      void finish();
    }
  }
  function reconcile(view: EditorView) {
    if (!view.editable || (!uploads.size && !released.size)) return;
    const replacement = resolveUploads(view.state);
    if (replacement) view.dispatch(replacement);
  }

  return {
    insert, refresh, reconcile,
    release(view: EditorView, ids: ReadonlySet<string>) {
      for (const id of ids) released.add(id);
      reconcile(view);
    },
    plugin: new Plugin({
      props: { nodeViews: { mention, attachmentBlock: attachment, attachmentInline: attachment } },
      appendTransaction(transactions, _, state) {
        return (uploads.size || released.size) && transactions.some(tr => isHistoryTransaction(tr) || tr.getMeta("uiEvent") === "paste") ? resolveUploads(state) : null;
      },
    }),
    destroy() {
      uploads.forEach(({ resource }) => URL.revokeObjectURL(resource.url));
      uploads.clear();
    },
  };
}
