import {
  decodeOrfMarkdownToDocument, encodeOrfDocumentToMarkdown, orfDocumentNormalizationPlugin, orfSchema,
} from "@orf/rich-text/document";
import { ValidationError, type Node } from "prosemirror-model";
import { EditorState, Selection, TextSelection, type SelectionBookmark } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ImagePreviewDialog, type ImagePreview } from "../../components/ImagePreviewDialog";
import { isImeComposingEvent } from "../../components/primitives/overlayUtils";
import type { RichTextEditorProps } from "@orf/rich-text/editor";
import { createEditorAssets } from "./editor/assets";
import { documentSlice } from "./editor/clipboard";
import { editorPlugins } from "./editor/commands";
import { EditorTools, type ToolsHandle } from "./editor/EditorTools";
import { interactionScope } from "./editor/interactionScope";
import type { EditorRange } from "./editor/suggestions";
import "prosemirror-view/style/prosemirror.css";
import "prosemirror-gapcursor/style/gapcursor.css";
import "./richText.css";

function toggleTask(view: EditorView, event: MouseEvent) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.hasAttribute("data-orf-task")) return false;
  event.preventDefault();
  if (view.editable) {
    const item = input.closest("li")!;
    const pos = view.posAtDOM(item, 0);
    const $item = view.state.doc.resolve(pos);
    view.dispatch(view.state.tr.setNodeAttribute($item.before(), "checked", !$item.parent.attrs.checked));
    view.focus();
  }
  return true;
}

export function RichTextEditor(props: RichTextEditorProps) {
  const { editable = true, placeholder, autoGrow = true, mentions, attachments } = props;
  const root = useRef<HTMLDivElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const tools = useRef<ToolsHandle>(null);
  const latest = useRef(props);
  const [active, setActive] = useState(false);
  const [composing, setComposing] = useState(false);
  const [preview, setPreview] = useState<ImagePreview>();
  const [hint, setHint] = useState("");
  const [snapshot, setSnapshot] = useState<EditorState>();
  const [session, setSession] = useState<{
    view: EditorView;
    portal: HTMLElement;
    assets: ReturnType<typeof createEditorAssets>;
    pickFiles: (range?: EditorRange) => void;
    closePreview: () => void;
  }>();

  useLayoutEffect(() => { latest.current = props; });
  useLayoutEffect(() => {
    const current = () => latest.current;
    const { initialDocument, initialClickCoords } = current();
    const portal = document.body.appendChild(document.createElement("div"));
    const scope = interactionScope(root.current!, portal, setActive, () => {
      if (current().editable !== false) current().onLeave?.();
    });
    const closePreview = () => {
      if (view.isDestroyed) return;
      scope.setModal(false);
      setPreview(undefined);
      if (window.matchMedia("(pointer: coarse)").matches) setActive(false);
      else view.focus();
    };
    const assets = createEditorAssets(current, image => {
      scope.setModal(true);
      const show = current().attachments?.onPreviewImage;
      if (show) {
        void show(image).catch(error => setHint(String(error))).finally(closePreview);
      } else setPreview(image);
    }, setHint);
    const picker = input.current!;
    let destination: SelectionBookmark | undefined;
    const pickFiles = (range?: EditorRange) => {
      if (!view.editable || !current().attachments?.onUploadAttachment) return;
      if (view.state.selection.$from.parent.type.spec.code) return setHint("代码块中不能插入附件");
      destination = (range ? TextSelection.create(view.state.doc, range.from, range.to) : view.state.selection).getBookmark();
      scope.setModal(true);
      picker.click();
    };
    const finishPick = () => {
      const files = Array.from(picker.files ?? []);
      picker.value = "";
      scope.setModal(false);
      view.focus();
      if (files.length) assets.insert(view, files, destination?.resolve(view.state.doc));
      destination = undefined;
    };
    picker.addEventListener("change", finishPick);
    picker.addEventListener("cancel", finishPick);

    const view = new EditorView(mount.current!, {
      state: EditorState.create({
        doc: initialDocument,
        plugins: [
          assets.plugin, orfDocumentNormalizationPlugin(),
          ...editorPlugins({
            onFiles: (files, pos) => assets.insert(view, files, pos == null ? undefined : { from: pos, to: pos }),
            openLink: () => tools.current?.openLink(),
            onHint: setHint,
          }),
        ],
      }),
      editable: () => current().editable !== false,
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": current().placeholder || "富文本编辑" },
      handleDOMEvents: {
        keydown: (view, event) => view.composing || isImeComposingEvent(event),
        compositionstart: () => { setComposing(true); return false; },
        compositionend: () => { setComposing(false); return false; },
        click: toggleTask,
      },
      handleKeyDown(view, event) {
        if (!view.editable) return false;
        if (tools.current?.keyDown(event)) return true;
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && current().onSubmitRequest) {
          current().onSubmitRequest?.();
          return true;
        }
        if (event.key === "Escape" && current().onCancelRequest) {
          current().onCancelRequest?.();
          return true;
        }
        return false;
      },
      dispatchTransaction(tr) {
        if (tr.docChanged && !view.editable) return;
        let result: ReturnType<EditorState["applyTransaction"]>;
        let markdown: string | undefined;
        try {
          result = view.state.applyTransaction(tr);
          if (result.state.doc !== view.state.doc) markdown = encodeOrfDocumentToMarkdown(result.state.doc);
        } catch (error) {
          if (!(error instanceof RangeError || error instanceof ValidationError)) throw error;
          setHint(error.message);
          view.updateState(view.state);
          return;
        }
        for (const transaction of result.transactions) {
          destination = destination?.map(transaction.mapping);
          tools.current?.map(transaction);
        }
        view.updateState(result.state);
        setSnapshot(result.state);
        setHint("");
        if (markdown !== undefined) current().onDocumentChange(result.state.doc, markdown);
      },
    });
    setSession({ view, portal, assets, pickFiles, closePreview });
    setSnapshot(view.state);
    if (initialClickCoords && view.editable) {
      const hit = view.posAtCoords({ left: initialClickCoords.clientX, top: initialClickCoords.clientY });
      if (hit) {
        const point = initialDocument.resolve(hit.pos);
        const selection = Selection.findFrom(point, 1, true) ?? Selection.findFrom(point, -1, true);
        if (selection) view.dispatch(view.state.tr.setSelection(selection));
      }
    }
    if (initialClickCoords || current().autoFocus) view.focus();
    return () => {
      picker.removeEventListener("change", finishPick);
      picker.removeEventListener("cancel", finishPick);
      scope.destroy();
      view.destroy();
      assets.destroy();
      portal.remove();
    };
  }, []);
  useLayoutEffect(() => {
    session?.view.setProps({
      editable: () => editable,
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": placeholder || "富文本编辑", "aria-readonly": String(!editable) },
    });
    if (session && editable) session.assets.reconcile(session.view);
  }, [session, editable, placeholder]);
  useLayoutEffect(() => { session?.assets.refresh(); }, [session, mentions, attachments]);
  useImperativeHandle(props.actionsRef, () => {
    const view = session?.view;
    function replaceDocument(doc: Node) {
      if (!view?.editable) return;
      view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content));
    }
    return {
      focus: () => view?.focus(),
      pickFiles: () => session?.pickFiles(),
      releaseAttachments: ids => session?.assets.release(session.view, ids),
      clear: () => replaceDocument(orfSchema.topNodeType.createAndFill()!),
      replaceDocument,
      insertMarkdown(markdown) {
        if (!view?.editable) return;
        const doc = decodeOrfMarkdownToDocument(markdown);
        view.dispatch(view.state.tr.replaceSelection(documentSlice(doc)).scrollIntoView());
        view.focus();
      },
    };
  }, [session]);

  const doc = snapshot?.doc ?? props.initialDocument;
  const empty = doc.childCount === 1 && doc.firstChild?.type === orfSchema.nodes.paragraph && doc.firstChild.content.size === 0;
  return (
    <div className="orf-editor" ref={root} data-active={active && editable}>
      <div ref={mount} className={autoGrow ? "orf-editor-page" : "orf-editor-page is-bounded"}
        data-placeholder={empty && !composing ? placeholder : undefined} />
      <input ref={input} type="file" multiple hidden />
      {hint && <div role="alert" className="orf-editor-hint">{hint}</div>}
      {props.footer}
      {session && active && editable && !composing && snapshot && !preview && createPortal(
        <EditorTools ref={tools} view={session.view} state={snapshot} mentions={mentions}
          upload={Boolean(attachments?.onUploadAttachment)} pickFiles={session.pickFiles} hint={setHint} />,
        session.portal,
      )}
      {preview && session && <ImagePreviewDialog preview={preview} onClose={session.closePreview} />}
    </div>
  );
}
