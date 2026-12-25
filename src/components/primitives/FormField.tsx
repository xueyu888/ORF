import { clsx } from "clsx";
import {
  Children,
  cloneElement,
  createContext,
  createElement,
  Fragment,
  forwardRef,
  isValidElement,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type TextareaHTMLAttributes,
  useContext,
  useId,
} from "react";

type FormFieldControlContextValue = {
  claimPrimaryId: (claimantId: string) => string | undefined;
  describedBy?: string;
  id: string;
  invalid: boolean;
};

const FormFieldContext = createContext<FormFieldControlContextValue | null>(null);

export function useFormFieldContext(): FormFieldControlContextValue | null {
  return useContext(FormFieldContext);
}

export type FormFieldControlProps = {
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling";
  id?: string;
};

export type UseFormFieldControlPropsOptions = FormFieldControlProps & {
  invalid?: boolean;
  type?: string;
};

function useFormFieldControlState(options: UseFormFieldControlPropsOptions = {}): {
  controlProps: FormFieldControlProps;
  invalid: boolean;
} {
  const fieldContext = useContext(FormFieldContext);
  const activeFieldContext = isHiddenInputType(options.type) ? null : fieldContext;
  const claimantId = useId();
  const explicitId = isNonEmptyString(options.id) ? options.id : undefined;

  if (explicitId && activeFieldContext && explicitId === activeFieldContext.id) {
    activeFieldContext.claimPrimaryId(claimantId);
  }

  const resolvedId = explicitId ?? activeFieldContext?.claimPrimaryId(claimantId);
  const resolvedInvalid =
    options.invalid ??
    (options["aria-invalid"] === true ||
      options["aria-invalid"] === "true" ||
      Boolean(activeFieldContext?.invalid));
  const resolvedAriaInvalid =
    options["aria-invalid"] ?? (resolvedInvalid ? true : undefined);
  const resolvedDescribedBy = mergeDescribedBy(
    options["aria-describedby"],
    activeFieldContext?.describedBy,
  );

  return {
    controlProps: {
      ...(resolvedDescribedBy !== undefined ? { "aria-describedby": resolvedDescribedBy } : {}),
      ...(resolvedAriaInvalid !== undefined ? { "aria-invalid": resolvedAriaInvalid } : {}),
      ...(resolvedId !== undefined ? { id: resolvedId } : {}),
    },
    invalid: resolvedInvalid,
  };
}

export function useFormFieldControlProps(
  options: UseFormFieldControlPropsOptions = {},
): FormFieldControlProps {
  return useFormFieldControlState(options).controlProps;
}

type FieldControlProps = {
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling";
  children?: ReactNode;
  id?: string;
  type?: string;
};

const nonControlIntrinsicTags = new Set([
  "div",
  "fieldset",
  "footer",
  "form",
  "header",
  "label",
  "li",
  "ol",
  "p",
  "section",
  "span",
  "ul",
]);

const nativeControlTags = new Set(["input", "select", "textarea"]);

function mergeDescribedBy(existing: string | undefined, extra: string | undefined): string | undefined {
  const parts = [
    ...(existing ? existing.split(/\s+/) : []),
    ...(extra ? extra.split(/\s+/) : []),
  ].filter(Boolean);
  if (parts.length === 0) return undefined;
  return Array.from(new Set(parts)).join(" ");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isHiddenInputType(type: unknown): boolean {
  return typeof type === "string" && type.trim().toLowerCase() === "hidden";
}

function isHiddenInputElement(element: ReactElement<FieldControlProps>): boolean {
  return (element.type === "input" || element.type === Input) && isHiddenInputType(element.props.type);
}

function isDirectControlElement(node: ReactNode): node is ReactElement<FieldControlProps> {
  return isValidElement<FieldControlProps>(node) && isKnownControlElement(node);
}

function isNativeControlElement(element: ReactElement<FieldControlProps>): boolean {
  return (
    typeof element.type === "string" &&
    nativeControlTags.has(element.type) &&
    !isHiddenInputElement(element)
  );
}

function isPrimitiveControlElement(element: ReactElement<FieldControlProps>): boolean {
  if (element.type === Textarea) return true;
  if (element.type === Input) return !isHiddenInputElement(element);
  return false;
}

function isKnownControlElement(element: ReactElement<FieldControlProps>): boolean {
  return isPrimitiveControlElement(element) || isNativeControlElement(element);
}

function isTraversableContainerElement(element: ReactElement<FieldControlProps>): boolean {
  if (element.type === Fragment) return true;
  return typeof element.type === "string" && nonControlIntrinsicTags.has(element.type);
}

type InspectedFormFieldTree = {
  controlCount: number;
  explicitIds: Set<string>;
  explicitOpaqueIds: Set<string>;
  firstExplicitControlId?: string;
  firstExplicitOpaqueId?: string;
  firstKnownControlKind?: "native" | "primitive";
  hasOpaqueComponent: boolean;
};

function inspectFormFieldTree(children: ReactNode): InspectedFormFieldTree {
  const explicitIds = new Set<string>();
  const explicitOpaqueIds = new Set<string>();
  let controlCount = 0;
  let firstExplicitControlId: string | undefined;
  let firstExplicitOpaqueId: string | undefined;
  let firstKnownControlKind: "native" | "primitive" | undefined;
  let hasOpaqueComponent = false;

  const visit = (node: ReactNode) => {
    Children.forEach(node, (child) => {
      if (!isValidElement<FieldControlProps>(child)) return;

      if (isHiddenInputElement(child)) return;

      if (isKnownControlElement(child)) {
        controlCount += 1;
        if (!firstKnownControlKind) {
          firstKnownControlKind = isNativeControlElement(child) ? "native" : "primitive";
        }
        if (isNonEmptyString(child.props.id)) {
          explicitIds.add(child.props.id);
          if (!firstExplicitControlId) {
            firstExplicitControlId = child.props.id;
          }
        }
        return;
      }

      if (isTraversableContainerElement(child)) {
        visit(child.props.children);
        return;
      }

      if (typeof child.type !== "string") {
        hasOpaqueComponent = true;
        if (!isHiddenInputType(child.props.type) && isNonEmptyString(child.props.id)) {
          explicitOpaqueIds.add(child.props.id);
          if (!firstExplicitOpaqueId) {
            firstExplicitOpaqueId = child.props.id;
          }
        }
      }
    });
  };

  visit(children);

  return {
    controlCount,
    explicitIds,
    explicitOpaqueIds,
    firstExplicitControlId,
    firstExplicitOpaqueId,
    firstKnownControlKind,
    hasOpaqueComponent,
  };
}

function enhanceNativeControlInTree(
  children: ReactNode,
  options: {
    describedBy?: string;
    fieldId: string;
    invalid: boolean;
    targetExistingId: boolean;
  },
): { enhanced: boolean; node: ReactNode } {
  let enhanced = false;

  const transform = (node: ReactNode): ReactNode => {
    if (enhanced || node === null || node === undefined || typeof node === "boolean") {
      return node;
    }

    if (Array.isArray(node)) {
      let changed = false;
      const mapped = node.map((item) => {
        if (enhanced) return item;
        const nextItem = transform(item);
        if (nextItem !== item) changed = true;
        return nextItem;
      });
      return changed ? createElement(Fragment, null, ...mapped) : node;
    }

    if (!isValidElement<FieldControlProps>(node)) {
      return node;
    }

    if (isNativeControlElement(node)) {
      const matchesTarget = options.targetExistingId
        ? node.props.id === options.fieldId
        : !isNonEmptyString(node.props.id);
      if (!matchesTarget) return node;
      enhanced = true;
      return cloneElement(node, {
        "aria-describedby": mergeDescribedBy(node.props["aria-describedby"], options.describedBy),
        "aria-invalid": node.props["aria-invalid"] ?? (options.invalid ? true : undefined),
        id: isNonEmptyString(node.props.id) ? node.props.id : options.fieldId,
      });
    }

    if (isTraversableContainerElement(node)) {
      const nextChildren = transform(node.props.children);
      if (nextChildren === node.props.children) return node;
      return cloneElement(node, undefined, nextChildren);
    }

    return node;
  };

  const nextNode = transform(children);
  return { enhanced, node: nextNode };
}

function warnDevFormFieldIssue(message: string) {
  if (typeof process !== "undefined" && process.env?.NODE_ENV === "production") {
    return;
  }
  const metaEnv = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env;
  if (metaEnv && !metaEnv.DEV) {
    return;
  }
  console.warn(`[FormField] ${message}`);
}

export type FormFieldProps = {
  children: ReactNode;
  className?: string;
  error?: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
  label: ReactNode;
  required?: boolean;
};

export function FormField({
  children,
  className,
  error,
  hint,
  htmlFor,
  label,
  required = false,
}: FormFieldProps) {
  const generatedId = useId();
  const directControl = isDirectControlElement(children) ? children : null;
  const explicitDirectControlId =
    directControl && isNonEmptyString(directControl.props.id)
      ? directControl.props.id
      : undefined;
  const normalizedHtmlFor = isNonEmptyString(htmlFor) ? htmlFor : undefined;
  const treeInfo = directControl ? null : inspectFormFieldTree(children);

  let fieldId: string;
  if (directControl && explicitDirectControlId) {
    if (normalizedHtmlFor && normalizedHtmlFor !== explicitDirectControlId) {
      warnDevFormFieldIssue(
        `htmlFor="${normalizedHtmlFor}" conflicts with direct control id="${explicitDirectControlId}"; using "${explicitDirectControlId}".`,
      );
    }
    fieldId = explicitDirectControlId;
  } else if (
    treeInfo &&
    !treeInfo.hasOpaqueComponent &&
    treeInfo.controlCount === 1 &&
    treeInfo.firstExplicitControlId &&
    normalizedHtmlFor &&
    !treeInfo.explicitIds.has(normalizedHtmlFor)
  ) {
    warnDevFormFieldIssue(
      `htmlFor="${normalizedHtmlFor}" conflicts with nested control id="${treeInfo.firstExplicitControlId}"; using "${treeInfo.firstExplicitControlId}".`,
    );
    fieldId = treeInfo.firstExplicitControlId;
  } else {
    const discoveredExplicitId =
      treeInfo?.firstExplicitControlId ??
      (treeInfo && treeInfo.controlCount === 0 ? treeInfo.firstExplicitOpaqueId : undefined);
    fieldId =
      normalizedHtmlFor ??
      explicitDirectControlId ??
      discoveredExplicitId ??
      generatedId;
  }

  const errorId = `${fieldId}-error`;
  const hintId = `${fieldId}-hint`;
  const describedById = error ? errorId : hint ? hintId : undefined;
  const isInvalid = Boolean(error);

  let renderedControl: ReactNode = children;
  let primaryIdPreAssigned = false;

  if (directControl) {
    renderedControl = cloneElement(directControl, {
      "aria-describedby": mergeDescribedBy(directControl.props["aria-describedby"], describedById),
      "aria-invalid": directControl.props["aria-invalid"] ?? (isInvalid ? true : undefined),
      id: explicitDirectControlId ?? fieldId,
    });
    primaryIdPreAssigned = true;
  } else if (treeInfo) {
    if (treeInfo.explicitIds.has(fieldId)) {
      primaryIdPreAssigned = true;
      renderedControl = enhanceNativeControlInTree(children, {
        describedBy: describedById,
        fieldId,
        invalid: isInvalid,
        targetExistingId: true,
      }).node;
    } else if (treeInfo.explicitOpaqueIds.has(fieldId)) {
      primaryIdPreAssigned = true;
    } else if (treeInfo.firstKnownControlKind === "native") {
      const enhancedNative = enhanceNativeControlInTree(children, {
        describedBy: describedById,
        fieldId,
        invalid: isInvalid,
        targetExistingId: false,
      });
      renderedControl = enhancedNative.node;
      primaryIdPreAssigned = enhancedNative.enhanced;
    }
  }

  const primaryClaimState: { ownerId: string | null } = {
    ownerId: primaryIdPreAssigned ? "__preassigned__" : null,
  };
  const contextValue: FormFieldControlContextValue = {
    claimPrimaryId: (claimantId: string) => {
      if (primaryClaimState.ownerId === null) {
        primaryClaimState.ownerId = claimantId;
        return fieldId;
      }
      return primaryClaimState.ownerId === claimantId ? fieldId : undefined;
    },
    describedBy: describedById,
    id: fieldId,
    invalid: isInvalid,
  };

  return (
    <div className={clsx("orf-primitive-field", isInvalid && "is-invalid", className)}>
      <label className="orf-primitive-field-label" htmlFor={fieldId}>
        <span>{label}</span>
        {required && <span className="orf-primitive-field-required" aria-hidden="true">*</span>}
      </label>
      <FormFieldContext.Provider value={contextValue}>
        <div className="orf-primitive-field-control">{renderedControl}</div>
      </FormFieldContext.Provider>
      {error ? (
        <p id={errorId} className="orf-primitive-field-error" role="alert">{error}</p>
      ) : hint ? (
        <p id={hintId} className="orf-primitive-field-hint">{hint}</p>
      ) : null}
    </div>
  );
}

export type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & {
  invalid?: boolean;
  size?: "sm" | "md";
};

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    className,
    id,
    invalid,
    size = "md",
    ...props
  },
  ref,
) {
  const { controlProps, invalid: resolvedInvalid } = useFormFieldControlState({
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    id,
    invalid,
    type: props.type,
  });

  return (
    <input
      ref={ref}
      id={controlProps.id}
      aria-describedby={controlProps["aria-describedby"]}
      aria-invalid={controlProps["aria-invalid"]}
      className={clsx(
        "orf-input orf-primitive-input",
        `orf-primitive-input-${size}`,
        resolvedInvalid && "is-invalid",
        className,
      )}
      {...props}
    />
  );
});

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  invalid?: boolean;
};

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  {
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    className,
    id,
    invalid,
    ...props
  },
  ref,
) {
  const { controlProps, invalid: resolvedInvalid } = useFormFieldControlState({
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    id,
    invalid,
  });

  return (
    <textarea
      ref={ref}
      id={controlProps.id}
      aria-describedby={controlProps["aria-describedby"]}
      aria-invalid={controlProps["aria-invalid"]}
      className={clsx(
        "orf-input orf-primitive-textarea",
        resolvedInvalid && "is-invalid",
        className,
      )}
      {...props}
    />
  );
});
