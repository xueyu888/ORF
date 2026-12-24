import { X } from "lucide-react";
import { useOrf } from "../state/OrfProvider";

export function Toasts() {
  const { toasts, removeToast } = useOrf();

  return (
    <div className="orf-toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="orf-toast-card orf-surface-elevated orf-text-primary">
          <div className="orf-toast-card-dot" aria-hidden="true" />
          <div className="orf-toast-card-message">{toast.message}</div>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => removeToast(toast.id)}
            className="orf-text-muted orf-hover-text orf-toast-card-close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
