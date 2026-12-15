import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AppIcon } from './Icon';

export interface SelectOption {
  value: string;
  label: string;
}

/**
 * Custom top-layer select built on native `popover="auto"` for consistent cross-OS styling.
 */
export function Select({
  value,
  onChange,
  options,
  className = '',
  ariaLabel,
  placeholder = '',
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  className?: string;
  ariaLabel?: string;
  placeholder?: string;
}) {
  const listboxId = useId();
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number }>({
    left: 0,
    top: 0,
    minWidth: 148,
  });

  const selected = options.find((o) => o.value === value);

  const updatePos = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const minWidth = Math.max(r.width, 148);
    const left = Math.min(Math.max(12, r.left), Math.max(12, window.innerWidth - minWidth - 12));
    const top = Math.min(r.bottom + 6, Math.max(12, window.innerHeight - 280));
    setPos({ left, top, minWidth });
  }, []);

  const closePopover = useCallback(() => {
    const pop = popRef.current;
    if (pop && pop.matches(':popover-open')) {
      try {
        pop.hidePopover();
      } catch {
        // ignore if already closed
      }
    }
    setOpen(false);
  }, []);

  const openPopover = useCallback(() => {
    updatePos();
    const pop = popRef.current;
    if (pop && !pop.matches(':popover-open')) {
      try {
        pop.showPopover();
      } catch {
        // ignore if unsupported
      }
    }
    setOpen(true);
  }, [updatePos]);

  useEffect(() => {
    const pop = popRef.current;
    if (!pop) return;
    const onToggle = (e: Event) => {
      const te = e as ToggleEvent;
      setOpen(te.newState === 'open');
    };
    pop.addEventListener('toggle', onToggle);
    return () => pop.removeEventListener('toggle', onToggle);
  }, []);

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const pop = popRef.current;
    if (!pop) return;
    const items = Array.from(pop.querySelectorAll<HTMLButtonElement>('button[role="option"]'));
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      closePopover();
      btnRef.current?.focus();
    } else if (e.key === 'ArrowDown' && items.length > 0) {
      e.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (e.key === 'ArrowUp' && items.length > 0) {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'Home' && items.length > 0) {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End' && items.length > 0) {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-label={ariaLabel}
        className={`mp-select ${className}`}
        onClick={() => {
          if (open) {
            closePopover();
          } else {
            openPopover();
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            openPopover();
            window.setTimeout(() => {
              const pop = popRef.current;
              const target =
                pop?.querySelector<HTMLButtonElement>('button[aria-selected="true"]') ||
                pop?.querySelector<HTMLButtonElement>('button[role="option"]');
              target?.focus();
            }, 16);
          }
        }}
      >
        <span className="truncate">{selected?.label ?? placeholder}</span>
        <AppIcon name="chevronDown" color="var(--ink-muted)" className="shrink-0" />
      </button>

      <div
        ref={popRef}
        id={listboxId}
        popover="auto"
        role="listbox"
        aria-label={ariaLabel}
        className="mp-popover-menu"
        style={{
          position: 'fixed',
          left: pos.left,
          top: pos.top,
          minWidth: pos.minWidth,
          maxHeight: 280,
          overflowY: 'auto',
        }}
        onKeyDown={handleListKeyDown}
      >
        <div className="flex flex-col gap-0.5">
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`flex w-full items-center justify-between gap-3 px-3 py-2 rounded-[8px] text-[13px] text-left cursor-pointer transition-colors ${
                  isSelected
                    ? 'font-medium text-[var(--text)] bg-[var(--surface-2)]'
                    : 'text-[var(--text)] hover:bg-[var(--surface-2)]'
                }`}
                onClick={() => {
                  onChange(opt.value);
                  closePopover();
                  btnRef.current?.focus();
                }}
              >
                <span className="truncate">{opt.label}</span>
                {isSelected && <AppIcon name="check" color="var(--accent-text)" className="shrink-0" />}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
