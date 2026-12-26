import { AlertTriangle, HelpCircle } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Dialog } from "./primitives/Dialog";
import { Button } from "./ui";

export type ConfirmDialogOptions = {
  cancelLabel?: string;
  confirmLabel?: string;
  description: ReactNode;
  title: string;
  tone?: "default" | "danger";
};

type ConfirmDialogRequest = ConfirmDialogOptions & {
  resolve: (confirmed: boolean) => void;
};

type ConfirmDialogContextValue = {
  confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
};

const ConfirmDialogContext = createContext<ConfirmDialogContextValue | null>(null);

export function ConfirmDialogProvider({
  children,
  resetKey,
}: {
  children: ReactNode;
  resetKey?: string | number;
}) {
  const [request, setRequest] = useState<ConfirmDialogRequest | null>(null);
  const requestRef = useRef<ConfirmDialogRequest | null>(null);
  const previousResetKeyRef = useRef(resetKey);

  const close = useCallback((confirmed: boolean) => {
    const current = requestRef.current;
    requestRef.current = null;
    setRequest(null);
    current?.resolve(confirmed);
  }, []);

  const confirm = useCallback((options: ConfirmDialogOptions) => new Promise<boolean>((resolve) => {
    requestRef.current?.resolve(false);
    const nextRequest = { ...options, resolve };
    requestRef.current = nextRequest;
    setRequest(nextRequest);
  }), []);

  useLayoutEffect(() => {
    if (previousResetKeyRef.current === resetKey) return;
    previousResetKeyRef.current = resetKey;
    close(false);
  }, [close, resetKey]);

  useLayoutEffect(() => () => {
    const current = requestRef.current;
    requestRef.current = null;
    current?.resolve(false);
  }, []);

  const value = useMemo(() => ({ confirm }), [confirm]);

  return (
    <ConfirmDialogContext.Provider value={value}>
      {children}
      {request && <ConfirmDialog request={request} onClose={close} />}
    </ConfirmDialogContext.Provider>
  );
}

export function useConfirmDialog() {
  const context = useContext(ConfirmDialogContext);
  if (!context) throw new Error("useConfirmDialog must be used inside ConfirmDialogProvider");
  return context.confirm;
}

function ConfirmDialog({
  onClose,
  request,
}: {
  onClose: (confirmed: boolean) => void;
  request: ConfirmDialogRequest;
}) {
  const descriptionId = useId();
  const danger = request.tone === "danger";
  const Icon = danger ? AlertTriangle : HelpCircle;
  const cancel = () => onClose(false);

  return (
    <Dialog
      open
      mobileBottomSheet
      role="alertdialog"
      size="sm"
      ariaDescribedBy={descriptionId}
      closeLabel="关闭确认框"
      onClose={cancel}
      title={request.title}
      subtitle={
        <span className="orf-confirm-dialog-intent" data-tone={request.tone}>
          <Icon className="h-4 w-4" aria-hidden="true" />
          确认操作
        </span>
      }
      footer={
        <>
          <Button type="button" variant="secondary" onClick={cancel}>
            {request.cancelLabel ?? "取消"}
          </Button>
          <Button
            data-autofocus="true"
            className="orf-confirm-dialog-confirm"
            type="button"
            variant={danger ? "danger" : "primary"}
            onClick={() => onClose(true)}
          >
            {request.confirmLabel ?? "确认"}
          </Button>
        </>
      }
    >
      <div className="orf-confirm-dialog-description" id={descriptionId}>{request.description}</div>
    </Dialog>
  );
}
