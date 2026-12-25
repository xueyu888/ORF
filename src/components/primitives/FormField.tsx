import { clsx } from "clsx";
import {
  cloneElement,
  createContext,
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
  describedBy?: string;
  id: string;
  invalid: boolean;
};

const FormFieldContext = createContext<FormFieldControlContextValue | null>(null);

export function useFormFieldContext(): FormFieldControlContextValue | null {
  return useContext(FormFieldContext);
}

type FieldControlProps = {
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling";
  id?: string;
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

function mergeDescribedBy(existing: string | undefined, extra: string | undefined): string | undefined {
  const parts = [
    ...(existing ? existing.split(/\s+/) : []),
    ...(extra ? extra.split(/\s+/) : []),
  ].filter(Boolean);
  if (parts.length === 0) return undefined;
  return Array.from(new Set(parts)).join(" ");
}

function isDirectControlElement(node: ReactNode): node is ReactElement<FieldControlProps> {
  if (!isValidElement<FieldControlProps>(node)) return false;
  if (node.type === Fragment) return false;
  if (typeof node.type === "string" && nonControlIntrinsicTags.has(node.type)) {
    return false;
  }
  return true;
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
  const explicitChildId =
    directControl && typeof directControl.props.id === "string" && directControl.props.id.length > 0
      ? directControl.props.id
      : undefined;
  const fieldId = htmlFor ?? explicitChildId ?? generatedId;
  const errorId = `${fieldId}-error`;
  const hintId = `${fieldId}-hint`;
  const describedById = error ? errorId : hint ? hintId : undefined;
  const isInvalid = Boolean(error);

  const renderedControl = directControl
    ? cloneElement(directControl, {
      "aria-describedby": mergeDescribedBy(directControl.props["aria-describedby"], describedById),
      "aria-invalid": directControl.props["aria-invalid"] ?? (isInvalid ? true : undefined),
      id: explicitChildId ?? fieldId,
    })
    : children;

  return (
    <div className={clsx("orf-primitive-field", isInvalid && "is-invalid", className)}>
      <label className="orf-primitive-field-label" htmlFor={fieldId}>
        <span>{label}</span>
        {required && <span className="orf-primitive-field-required" aria-hidden="true">*</span>}
      </label>
      <FormFieldContext.Provider value={{ describedBy: describedById, id: fieldId, invalid: isInvalid }}>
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
  const fieldContext = useContext(FormFieldContext);
  const resolvedId = id ?? fieldContext?.id;
  const resolvedInvalid = invalid ?? (ariaInvalid === true || ariaInvalid === "true" || Boolean(fieldContext?.invalid));
  const resolvedAriaInvalid = ariaInvalid ?? (resolvedInvalid ? true : undefined);
  const resolvedDescribedBy = mergeDescribedBy(ariaDescribedBy, fieldContext?.describedBy);

  return (
    <input
      ref={ref}
      id={resolvedId}
      aria-describedby={resolvedDescribedBy}
      aria-invalid={resolvedAriaInvalid}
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
  const fieldContext = useContext(FormFieldContext);
  const resolvedId = id ?? fieldContext?.id;
  const resolvedInvalid = invalid ?? (ariaInvalid === true || ariaInvalid === "true" || Boolean(fieldContext?.invalid));
  const resolvedAriaInvalid = ariaInvalid ?? (resolvedInvalid ? true : undefined);
  const resolvedDescribedBy = mergeDescribedBy(ariaDescribedBy, fieldContext?.describedBy);

  return (
    <textarea
      ref={ref}
      id={resolvedId}
      aria-describedby={resolvedDescribedBy}
      aria-invalid={resolvedAriaInvalid}
      className={clsx(
        "orf-input orf-primitive-textarea",
        resolvedInvalid && "is-invalid",
        className,
      )}
      {...props}
    />
  );
});
