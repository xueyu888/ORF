import { Search } from "lucide-react";
import { type KeyboardEvent, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { Popover } from "../../../components/primitives/Popover";
import { Sheet } from "../../../components/primitives/Sheet";
import { useChatMobileViewport } from "../channels/useChatMobileViewport";
import { ChatReactionEmoji } from "./ChatReactionEmoji";
import { searchChatReactionOptions } from "./chatReactions";

type ChatReactionPickerProps = {
  anchorRef: RefObject<HTMLElement | null>;
  emptyLabel?: string;
  label?: string;
  onClose: () => void;
  onSelect: (emojiName: string) => void;
  searchPlaceholder?: string;
};

export function ChatReactionPicker({
  anchorRef,
  emptyLabel = "没有匹配反应",
  label = "添加反应",
  onClose,
  onSelect,
  searchPlaceholder = "搜索反应",
}: ChatReactionPickerProps) {
  const mobile = useChatMobileViewport();
  const gridId = useId();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  const options = useMemo(() => searchChatReactionOptions(query), [query]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, query]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || options.length === 0) return;
    if (event.key === "Enter") {
      event.preventDefault();
      onSelect(options[selectedIndex].emojiName);
      return;
    }
    const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 6, ArrowUp: -6 }[event.key];
    if (!delta) return;
    event.preventDefault();
    setSelectedIndex((index) => ((index + delta) % options.length + options.length) % options.length);
  };

  const picker = (
    <div className="orf-chat-emoji-picker">
      <label className="orf-chat-emoji-search">
        <Search className="h-3.5 w-3.5" />
        <input
          role="combobox"
          aria-label={searchPlaceholder}
          aria-controls={gridId}
          aria-expanded
          aria-activedescendant={options.length ? `${gridId}-${selectedIndex}` : undefined}
          data-autofocus={!mobile}
          value={query}
          placeholder={searchPlaceholder}
          onKeyDown={handleSearchKeyDown}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedIndex(0);
          }}
        />
      </label>
      <div className="orf-chat-emoji-grid" id={gridId} role="listbox" aria-label={label}>
        {options.length > 0 ? (
          options.map((option, index) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              ref={selectedIndex === index ? selectedRef : undefined}
              id={`${gridId}-${index}`}
              className={selectedIndex === index ? "orf-chat-emoji-option orf-chat-emoji-option-active" : "orf-chat-emoji-option"}
              key={option.emojiName}
              title={option.label}
              aria-label={option.label}
              aria-selected={selectedIndex === index}
              onMouseEnter={() => setSelectedIndex(index)}
              onClick={() => onSelect(option.emojiName)}
            >
              <ChatReactionEmoji decorative emojiName={option.emojiName} size="picker" />
            </button>
          ))
        ) : (
          <div className="orf-chat-emoji-empty">{emptyLabel}</div>
        )}
      </div>
    </div>
  );

  return mobile ? (
    <Sheet open side="bottom" title={label} onClose={onClose}>{picker}</Sheet>
  ) : (
    <Popover open anchorRef={anchorRef} ariaLabel={label} className="orf-chat-emoji-popover" preferredPlacement="top" onClose={onClose}>
      {picker}
    </Popover>
  );
}
