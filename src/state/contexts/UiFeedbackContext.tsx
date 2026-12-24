import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { BountySource } from "../../types/orf";

export type ModalType = "newResult" | "recruitChallengers" | "reinforceChallengers" | null;

export interface ModalState {
  type: ModalType;
  objectiveId?: string;
  source?: BountySource;
}

export interface ToastMessage {
  id: string;
  message: string;
}

export interface UiFeedbackActionsValue {
  notify: (message: string) => void;
  dismissToast: (id: string) => void;
  removeToast: (id: string) => void;
  openModal: (modal: ModalState) => void;
  closeModal: () => void;
}

export interface UiFeedbackContextValue extends UiFeedbackActionsValue {
  toasts: ToastMessage[];
  modal: ModalState;
}

interface UiFeedbackInternalValue extends UiFeedbackActionsValue {
  setToastEnabled: (enabled: boolean) => void;
}

const UiFeedbackActionsContext = createContext<UiFeedbackInternalValue | null>(null);
const UiFeedbackContext = createContext<UiFeedbackContextValue | null>(null);

export function UiFeedbackProvider({ children }: { children: ReactNode }) {
  const toastEnabledRef = useRef(true);
  const [modal, setModal] = useState<ModalState>({ type: null });
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const setToastEnabled = useCallback((enabled: boolean) => {
    toastEnabledRef.current = enabled;
  }, []);

  const notify = useCallback((message: string) => {
    if (!toastEnabledRef.current) {
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setToasts((items) => [...items, { id, message }]);
    window.setTimeout(() => setToasts((items) => items.filter((item) => item.id !== id)), 3600);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((items) => items.filter((item) => item.id !== id));
  }, []);

  const openModal = useCallback((nextModal: ModalState) => {
    setModal(nextModal);
  }, []);

  const closeModal = useCallback(() => {
    setModal({ type: null });
  }, []);

  const internalActions = useMemo<UiFeedbackInternalValue>(
    () => ({
      closeModal,
      dismissToast,
      notify,
      openModal,
      removeToast: dismissToast,
      setToastEnabled,
    }),
    [closeModal, dismissToast, notify, openModal, setToastEnabled],
  );

  const feedbackValue = useMemo<UiFeedbackContextValue>(
    () => ({
      closeModal,
      dismissToast,
      modal,
      notify,
      openModal,
      removeToast: dismissToast,
      toasts,
    }),
    [closeModal, dismissToast, modal, notify, openModal, toasts],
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
