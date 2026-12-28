import { useSyncExternalStore } from "react";

export type IssueCommandActionId =
  | "triageAccept"
  | "triageAcceptAndAssign"
  | "triageDecline"
  | "triageDuplicate"
  | "assignToMe"
  | "stage"
  | "assignee"
  | "priority"
  | "labels"
  | "project"
  | "milestone"
  | "startDate"
  | "dueDate"
  | "closedAt"
  | "copyBranch"
  | "copyKey"
  | "copyLink"
  | "addSubIssue";

export type IssueCommandContextValue = {
  readonly id: string;
  readonly label: string;
  readonly availableActions: readonly IssueCommandActionId[];
  readonly execute: (action: IssueCommandActionId) => void;
};

let currentContext: IssueCommandContextValue | null = null;
const listeners = new Set<() => void>();

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

export function registerIssueCommandContext(value: IssueCommandContextValue): () => void {
  // A menu can hand focus to a picker on the next frame, after the original target has gone.
  const registered: IssueCommandContextValue = {
    ...value,
    execute(action) {
      if (currentContext === registered && value.availableActions.includes(action)) value.execute(action);
    },
  };
  currentContext = registered;
  emitChange();
  return () => {
    if (currentContext === registered) {
      currentContext = null;
      emitChange();
    }
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): IssueCommandContextValue | null {
  return currentContext;
}

export function useIssueCommandContext(): IssueCommandContextValue | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
