import { clsx } from "clsx";
import {
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
  useId,
} from "react";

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
  const fieldId = htmlFor ?? generatedId;

  return (
    <div className={clsx("orf-primitive-field", error && "is-invalid", className)}>
      <label className="orf-primitive-field-label" htmlFor={fieldId}>
        <span>{label}</span>
        {required && <span className="orf-primitive-field-required" aria-hidden="true">*</span>}
      </label>
      <div className="orf-primitive-field-control">{children}</div>
      {error ? (
        <p className="orf-primitive-field-error" role="alert">{error}</p>
      ) : hint ? (
        <p className="orf-primitive-field-hint">{hint}</p>
      ) : null}
    </div>
  );
}

export type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & {
  invalid?: boolean;
  size?: "sm" | "md";
};

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, invalid = false, size = "md", ...props },
  ref,
) {
  return (
    <input
      ref={ref}
      aria-invalid={invalid || props["aria-invalid"] ? true : undefined}
      className={clsx(
        "orf-input orf-primitive-input",
        `orf-primitive-input-${size}`,
        invalid && "is-invalid",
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
  { className, invalid = false, ...props },
  ref,
) {
  return (
    <textarea
      ref={ref}
      aria-invalid={invalid || props["aria-invalid"] ? true : undefined}
      className={clsx(
        "orf-input orf-primitive-textarea",
        invalid && "is-invalid",
        className,
      )}
      {...props}
    />
  );
});
