import { Loader2 } from "lucide-react";
import type { ComponentPropsWithRef } from "react";
import { clsx } from "clsx";

type ButtonVariant = "ghost" | "primary" | "secondary";

export function FeedbackButton({
  children,
  className,
  loading,
  size = "md",
  variant = "primary",
  ...props
}: ComponentPropsWithRef<"button"> & {
  loading?: boolean;
  size?: "md" | "sm";
  variant?: ButtonVariant;
}) {
  return (
    <button
      {...props}
      className={clsx("feedback-button", className)}
      data-variant={variant}
      data-size={size}
      disabled={props.disabled || loading}
      type={props.type ?? "button"}
    >
      {loading ? <Loader2 aria-hidden="true" className="feedback-spin" /> : null}
      {children}
    </button>
  );
}
