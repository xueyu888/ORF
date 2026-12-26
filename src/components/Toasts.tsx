import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useUiFeedback } from "../state/contexts";

export function Toasts() {
  const { toasts, dismissToast } = useUiFeedback();

  return createPortal(
    <div className="orf-toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="orf-toast-card">
          <div className="orf-toast-card-dot" aria-hidden="true" />
          <div className="orf-toast-card-message">{toast.message}</div>
          {toast.action && <button type="button" className="orf-toast-action" onClick={() => {
            dismissToast(toast.id);
            toast.action?.run();
          }}>{toast.action.label}</button>}
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => dismissToast(toast.id)}
            className="orf-toast-card-close"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
