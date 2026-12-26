import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from "react";

export interface ToastMessage {
  id: string;
  message: string;
  action?: { label: string; run: () => void };
}

export interface UiFeedbackActionsValue {
  notify: (message: string, action?: ToastMessage["action"]) => void;
  dismissToast: (id: string) => void;
  removeToast: (id: string) => void;
}

export interface UiFeedbackContextValue extends UiFeedbackActionsValue {
  toasts: ToastMessage[];
}

interface UiFeedbackInternalValue extends UiFeedbackActionsValue {
  setToastEnabled: (enabled: boolean) => void;
}

const UiFeedbackActionsContext = createContext<UiFeedbackInternalValue | null>(null);
const UiFeedbackContext = createContext<UiFeedbackContextValue | null>(null);

export function UiFeedbackProvider({ children }: { children: ReactNode }) {
  const toastEnabledRef = useRef(true);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const setToastEnabled = useCallback((enabled: boolean) => {
    toastEnabledRef.current = enabled;
  }, []);

  const notify = useCallback((message: string, action?: ToastMessage["action"]) => {
    if (!toastEnabledRef.current) {
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setToasts((items) => [...items, { id, message, action }]);
    window.setTimeout(() => setToasts((items) => items.filter((item) => item.id !== id)), action ? 5000 : 3600);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((items) => items.filter((item) => item.id !== id));
  }, []);

  const internalActions = useMemo<UiFeedbackInternalValue>(
    () => ({
      dismissToast,
      notify,
      removeToast: dismissToast,
      setToastEnabled,
    }),
    [dismissToast, notify, setToastEnabled],
  );

  const feedbackValue = useMemo<UiFeedbackContextValue>(
    () => ({
      dismissToast,
      notify,
      removeToast: dismissToast,
      toasts,
    }),
    [dismissToast, notify, toasts],
  );

  return (
    <UiFeedbackActionsContext.Provider value={internalActions}>
      <UiFeedbackContext.Provider value={feedbackValue}>
        {children}
      </UiFeedbackContext.Provider>
    </UiFeedbackActionsContext.Provider>
  );
}

export function useUiFeedback(): UiFeedbackContextValue {
  const context = useContext(UiFeedbackContext);
  if (!context) {
    throw new Error("useUiFeedback must be used inside UiFeedbackProvider");
  }
  return context;
}

export function useUiFeedbackActions(): UiFeedbackActionsValue {
  const context = useContext(UiFeedbackActionsContext);
  if (!context) {
    throw new Error("useUiFeedbackActions must be used inside UiFeedbackProvider");
  }
  return context;
}

export function useSetToastEnabled(): (enabled: boolean) => void {
  const context = useContext(UiFeedbackActionsContext);
  if (!context) {
    throw new Error("useSetToastEnabled must be used inside UiFeedbackProvider");
  }
  return context.setToastEnabled;
}
