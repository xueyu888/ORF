import { clsx } from "clsx";
import { Leaf, Search } from "lucide-react";
import { Children, isValidElement } from "react";
import type { ReactElement, ReactNode } from "react";
import { Dialog } from "../../components/primitives";
import { SelectMenu, type SelectOption } from "../../components/SelectMenu";
import { Button, type ButtonSize, type ButtonVariant } from "../../components/ui";

type BadgeTone = "neutral" | "accent" | "gold" | "warning" | "success" | "danger";

export function BountyCardSurface({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <article className={clsx("bounty-card", className)}>{children}</article>;
}

export function BountyButton({
  children,
  className,
  disabled,
  form,
  loading,
  onClick,
  size = "md",
  type = "button",
  variant = "primary",
}: {
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  form?: string;
  loading?: boolean;
  onClick?: () => void;
  size?: ButtonSize;
  type?: "button" | "submit";
  variant?: ButtonVariant;
}) {
  return (
    <Button className={className} disabled={disabled} form={form} loading={loading} onClick={onClick} size={size} type={type} variant={variant}>
      {children}
    </Button>
  );
}

export function BountyBadge({ children, tone = "neutral" }: { children: ReactNode; tone?: BadgeTone }) {
  return <span className={clsx("bounty-badge", `bounty-badge-${tone}`)}>{children}</span>;
}

export function BountyEmptyState({
  action,
  description,
  icon,
  title,
  tone = "default",
}: {
  action?: ReactNode;
  description: string;
  icon?: ReactNode;
  title: string;
  tone?: "default" | "danger";
}) {
  return (
    <div
      className="bounty-empty-state"
      data-tone={tone === "danger" ? "danger" : undefined}
      role={tone === "danger" ? "alert" : undefined}
    >
      <div className="bounty-empty-icon">
        {icon ?? <Leaf aria-hidden="true" />}
      </div>
      <strong>{title}</strong>
      <p>{description}</p>
      {action ? <div className="bounty-empty-action">{action}</div> : null}
    </div>
  );
}

export function BountyTextInput({
  ariaLabel,
  onValueChange,
  placeholder,
  value,
}: {
  ariaLabel: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  value: string;
}) {
  return (
    <label className="bounty-search-box">
      <span className="sr-only">{ariaLabel}</span>
      <Search aria-hidden="true" />
      <input aria-label={ariaLabel} value={value} onChange={(event) => onValueChange(event.target.value)} placeholder={placeholder} />
    </label>
  );
}

export function BountySelect({
  children,
  label,
  onChange,
  value,
}: {
  children: ReactNode;
  label: string;
  onChange: (value: string) => void;
  value: string;
}) {
  const options = bountySelectOptionsFromChildren(children);

  return (
    <div className="bounty-select-label">
      <span>{label}</span>
      <SelectMenu
        ariaLabel={label}
        className="bounty-select-menu"
        onChange={onChange}
        options={options}
        value={value}
        variant="filter"
      />
    </div>
  );
}

function bountySelectOptionsFromChildren(children: ReactNode): Array<SelectOption<string>> {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement(child)) return [];

    const props = (child as ReactElement<{
      children?: ReactNode;
      disabled?: boolean;
      label?: string;
      value?: number | string;
    }>).props;
    const label = props.label ?? bountySelectOptionText(props.children);
    const value = props.value === undefined ? label : String(props.value);

    return [{ disabled: props.disabled, label, value }];
  });
}

function bountySelectOptionText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "number" || typeof node === "string") return String(node);
  if (Array.isArray(node)) return node.map(bountySelectOptionText).join("");
  if (isValidElement(node)) {
    return bountySelectOptionText((node as ReactElement<{ children?: ReactNode }>).props.children);
  }
  return "";
}

export function BountyDialog({
  children,
  className,
  footer,
  onClose,
  open = true,
  subtitle,
  title,
  variant,
}: {
  children: ReactNode;
  className?: string;
  footer?: ReactNode;
  onClose: () => void;
  open?: boolean;
  subtitle?: string;
  title: string;
  variant?: "confirm";
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      footer={footer}
      unstyled
      backdropClassName="bounty-modal show"
      className={clsx("bounty-modal-card", variant === "confirm" && "bounty-modal-card-confirm", className)}
      closeButtonClassName="bounty-modal-close"
      headerClassName="bounty-modal-head"
      bodyClassName="bounty-modal-body"
      footerClassName="bounty-modal-footer"
    >
      {children}
    </Dialog>
  );
}
