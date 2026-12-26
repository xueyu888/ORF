import { clsx } from "clsx";
import { Check, ChevronDown, Search } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { Popover } from "./primitives/Popover";
import { isImeComposingEvent } from "./primitives/overlayUtils";

export type SelectOption<Value extends string> = {
  value: Value;
  label: string;
  description?: string;
  disabled?: boolean;
  alwaysVisible?: boolean;
};

type SelectControlProps<Value extends string> = {
  ariaLabel: string;
  className?: string;
  disabled?: boolean;
  leadingIcon?: ReactNode;
  options: Array<SelectOption<Value>>;
  searchable?: boolean;
  searchPlaceholder?: string;
  stopPropagation?: boolean;
  title?: string;
  variant?: "filter" | "chip";
};

export function SelectMenu<Value extends string>({
  value, onChange, placeholder = "请选择", ...props
}: SelectControlProps<Value> & {
  value: Value;
  onChange: (value: Value) => void;
  onSearchQueryChange?: (query: string) => void;
  placeholder?: string;
}) {
  return (
    <SelectControl
      {...props}
      selectedLabel={props.options.find((option) => option.value === value)?.label ?? placeholder}
      selectedValues={new Set([value])}
      onSelect={(next) => { if (next !== value) onChange(next); }}
    />
  );
}

export function MultiSelectMenu<Value extends string>({
  allValue, values, onChange, placeholder = "请选择", ...props
}: SelectControlProps<Value> & {
  allValue?: Value;
  values: readonly Value[];
  onChange: (values: Value[]) => void;
  placeholder?: string;
}) {
  function toggle(value: Value) {
    if (allValue && value === allValue) return onChange([]);
    const next = new Set(values);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    if (allValue) next.delete(allValue);
    onChange(Array.from(next));
  }

  return (
    <SelectControl
      {...props}
      multiselect
      selectedLabel={multiSelectLabel({ allValue, options: props.options, placeholder, values })}
      selectedValues={new Set(values.length === 0 && allValue ? [allValue] : values)}
      onSelect={toggle}
    />
  );
}

function SelectControl<Value extends string>({
  ariaLabel,
  className,
  disabled = false,
  leadingIcon,
  multiselect = false,
  onSelect,
  onSearchQueryChange,
  options,
  searchable = false,
  searchPlaceholder = "搜索选项",
  selectedLabel,
  selectedValues,
  stopPropagation = false,
  title,
  variant = "filter",
}: SelectControlProps<Value> & {
  multiselect?: boolean;
  onSelect: (value: Value) => void;
  onSearchQueryChange?: (query: string) => void;
  selectedLabel: string;
  selectedValues: ReadonlySet<Value>;
}) {
  const [open, setOpen] = useState(false);
  const [activeValue, setActiveValue] = useState<Value | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const visibleOptions = searchable ? filterSelectOptions(options, searchQuery) : options;
  const enabled = visibleOptions.filter((option) => !option.disabled);
  const query = normalizeSelectSearchText(searchQuery);
  const active = enabled.find((option) => option.value === activeValue)
    ?? (query
      ? enabled.find((option) => selectOptionMatchesSearch(option, query))
      : enabled.find((option) => selectedValues.has(option.value)) ?? enabled[0]);
  const activeId = open && active ? `${menuId}-option-${visibleOptions.indexOf(active)}` : undefined;

  useLayoutEffect(() => {
    if (!activeId) return;
    const frame = requestAnimationFrame(() => activeOptionRef.current?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [activeId, searchQuery]);

  function updateSearchQuery(query: string) {
    setActiveValue(null);
    setSearchQuery(query);
    onSearchQueryChange?.(query);
  }

  function closeMenu() {
    setOpen(false);
    if (searchQuery) updateSearchQuery("");
    else setActiveValue(null);
  }

  function selectOption(option: SelectOption<Value>) {
    if (option.disabled || disabled) return;
    if (multiselect) {
      setActiveValue(option.value);
    } else {
      triggerRef.current?.focus({ preventScroll: true });
      setOpen(false);
      updateSearchQuery("");
    }
    onSelect(option.value);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || isImeComposingEvent(event) || event.defaultPrevented) return;
    const { key } = event;
    if (open && (key === "Enter" || (key === " " && !searchable))) {
      event.preventDefault();
      event.stopPropagation();
      if (active) selectOption(active);
      return;
    }
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;

    event.preventDefault();
    event.stopPropagation();
    setOpen(true);
    if (!enabled.length) return;
    if (key === "Home" || ((!open || !active) && key === "ArrowDown")) {
      setActiveValue(enabled[0].value);
    } else if (key === "End" || !open || !active) {
      setActiveValue(enabled[enabled.length - 1].value);
    } else {
      const step = key === "ArrowDown" ? 1 : -1;
      const next = (enabled.indexOf(active) + step + enabled.length) % enabled.length;
      setActiveValue(enabled[next].value);
    }
  }

  return (
    <div
      className={clsx("orf-select-menu", multiselect && "orf-select-menu-multi", `orf-select-menu-${variant}`, open && "orf-select-menu-open", disabled && "orf-select-menu-disabled", className)}
      data-no-row-edit={stopPropagation ? "true" : undefined}
      onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
      onDoubleClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
      onKeyDown={handleKeyDown}
    >
      <button
        ref={triggerRef}
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className={clsx("orf-select-trigger", variant === "filter" && "orf-floating-control")}
        disabled={disabled}
        onClick={() => open ? closeMenu() : setOpen(true)}
        title={title}
        type="button"
      >
        {leadingIcon && <span className="orf-select-icon" aria-hidden="true">{leadingIcon}</span>}
        <span className="orf-select-value">{selectedLabel}</span>
        <ChevronDown className="orf-select-chevron" aria-hidden="true" />
      </button>
      {open && (
        <Popover
          anchorRef={triggerRef}
          className={clsx("orf-select-popover", `orf-select-popover-${variant}`, searchable && "orf-select-popover-searchable")}
          maxHeight={searchable ? 360 : 320}
          minWidth={searchable ? 188 : variant === "chip" ? 108 : undefined}
          onClose={closeMenu}
          open
          role="presentation"
        >
          {searchable && (
            <label className="orf-select-search">
              <Search className="h-4 w-4" aria-hidden="true" />
              <input
                role="combobox"
                aria-autocomplete="list"
                aria-activedescendant={activeId}
                aria-controls={menuId}
                aria-expanded="true"
                aria-label={`搜索${ariaLabel}`}
                autoComplete="off"
                data-autofocus="true"
                placeholder={searchPlaceholder}
                type="search"
                value={searchQuery}
                onChange={(event) => updateSearchQuery(event.target.value)}
              />
            </label>
          )}
          <div
            id={menuId}
            className="orf-select-options"
            role="listbox"
            aria-activedescendant={searchable ? undefined : activeId}
            aria-label={ariaLabel}
            aria-multiselectable={multiselect || undefined}
            data-autofocus={!searchable || undefined}
            tabIndex={-1}
          >
            {visibleOptions.map((option, index) => {
              const selected = selectedValues.has(option.value);
              return (
                <button
                  key={option.value}
                  id={`${menuId}-option-${index}`}
                  ref={active === option ? activeOptionRef : undefined}
                  aria-selected={selected}
                  className={clsx("orf-select-option", selected && "orf-select-option-selected", active === option && "orf-select-option-active")}
                  data-select-option-value={option.value}
                  disabled={option.disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectOption(option)}
                  role="option"
                  tabIndex={-1}
                  type="button"
                >
                  <span className="orf-select-option-rune" aria-hidden="true" />
                  <span className="orf-select-option-copy">
                    <span className="orf-select-option-label">{option.label}</span>
                    {option.description && <span className="orf-select-option-description">{option.description}</span>}
                  </span>
                  {selected && <Check className="orf-select-option-check" aria-hidden="true" />}
                </button>
              );
            })}
            {searchable && !hasSelectOptionSearchMatch(options, searchQuery) && <div className="orf-select-empty">没有匹配项</div>}
          </div>
        </Popover>
      )}
    </div>
  );
}

function multiSelectLabel<Value extends string>(input: {
  allValue?: Value;
  options: Array<SelectOption<Value>>;
  placeholder: string;
  values: readonly Value[];
}) {
  const selectedValues = input.values.filter((value) => value !== input.allValue);
  if (selectedValues.length === 0) {
    return input.options.find((option) => option.value === input.allValue)?.label ?? input.placeholder;
  }

  const labels = selectedValues
    .map((value) => input.options.find((option) => option.value === value)?.label ?? value);
  if (labels.length <= 2) return labels.join("、");
  return `${labels[0]}等 ${labels.length} 项`;
}

export function filterSelectOptions<Value extends string>(options: Array<SelectOption<Value>>, query: string) {
  const normalizedQuery = normalizeSelectSearchText(query);
  if (!normalizedQuery) return options;
  return options.filter((option) => option.alwaysVisible || selectOptionMatchesSearch(option, normalizedQuery));
}

export function hasSelectOptionSearchMatch<Value extends string>(options: Array<SelectOption<Value>>, query: string) {
  const normalizedQuery = normalizeSelectSearchText(query);
  return !normalizedQuery || options.some((option) => selectOptionMatchesSearch(option, normalizedQuery));
}

function selectOptionMatchesSearch<Value extends string>(option: SelectOption<Value>, normalizedQuery: string) {
  return [option.label, option.description, option.value].some((value) => normalizeSelectSearchText(value ?? "").includes(normalizedQuery));
}

function normalizeSelectSearchText(value: string) {
  return value.trim().toLocaleLowerCase();
}
