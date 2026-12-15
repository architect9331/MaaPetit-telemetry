import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AppIcon, type IconName } from './Icon';

export interface MenuLeafItem {
  id: string;
  label: string;
  icon?: IconName;
  onSelect?: () => void;
  children?: MenuLeafItem[];
}

interface Point {
  x: number;
  y: number;
}

function pointInTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const sign = (p1: Point, p2: Point, p3: Point) =>
    (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

const OPEN_DELAY_MS = 120;
const CLOSE_DELAY_MS = 220;
const BRIDGE_TIMEOUT_MS = 320;

export function CascadeMenu({
  label,
  active = false,
  items,
  onDirectClick,
  triggerClassName = '',
  labelClassName = '',
}: {
  label: string;
  active?: boolean;
  items: MenuLeafItem[];
  onDirectClick?: () => void;
  triggerClassName?: string;
  labelClassName?: string;
}) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const rootPopoverRef = useRef<HTMLDivElement | null>(null);
  const submenuPopoverRef = useRef<HTMLDivElement | null>(null);

  const [open, setOpen] = useState(false);
  const [openSubId, setOpenSubId] = useState<string | null>(null);
  const [rootPos, setRootPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [subPos, setSubPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const bridgeRef = useRef<{
    apex: Point;
    topEdge: Point;
    bottomEdge: Point;
    lastX: number;
    leftSide: boolean;
    timer: number | null;
  } | null>(null);
  const subTriggerEls = useRef<Record<string, HTMLButtonElement | null>>({});

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearBridge = useCallback(() => {
    if (bridgeRef.current?.timer) {
      window.clearTimeout(bridgeRef.current.timer);
    }
    bridgeRef.current = null;
    const subEl = submenuPopoverRef.current;
    if (subEl) {
      subEl.removeAttribute('data-bridge');
    }
  }, []);

  const positionRoot = useCallback(() => {
    const trig = triggerRef.current;
    if (!trig) return;
    const r = trig.getBoundingClientRect();
    const estWidth = 232;
    const left = Math.min(Math.max(12, r.left), Math.max(12, window.innerWidth - estWidth - 12));
    const top = Math.min(r.bottom + 8, window.innerHeight - 240);
    setRootPos({ left, top });
  }, []);

  const positionSubmenu = useCallback((parentBtn: HTMLElement) => {
    const r = parentBtn.getBoundingClientRect();
    const estWidth = 228;
    const fitsRight = r.right + 8 + estWidth <= window.innerWidth - 12;
    const left = fitsRight ? r.right + 6 : Math.max(12, r.left - estWidth - 6);
    const top = Math.min(Math.max(12, r.top - 8), Math.max(12, window.innerHeight - 260));
    setSubPos({ left, top });
  }, []);

  const openMenuImmediate = useCallback(() => {
    clearTimers();
    positionRoot();
    setOpen(true);
    const pop = rootPopoverRef.current;
    if (pop && !pop.matches(':popover-open')) {
      try {
        pop.showPopover();
      } catch {
        // ignore if already open or unsupported
      }
    }
  }, [clearTimers, positionRoot]);

  const closeAll = useCallback(() => {
    clearTimers();
    clearBridge();
    setOpenSubId(null);
    setOpen(false);
    const sub = submenuPopoverRef.current;
    if (sub && sub.matches(':popover-open')) {
      try {
        sub.hidePopover();
      } catch {
        // ignore
      }
    }
    const pop = rootPopoverRef.current;
    if (pop && pop.matches(':popover-open')) {
      try {
        pop.hidePopover();
      } catch {
        // ignore
      }
    }
  }, [clearBridge, clearTimers]);

  const scheduleOpen = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (open) return;
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      openMenuImmediate();
    }, OPEN_DELAY_MS);
  }, [open, openMenuImmediate]);

  const scheduleClose = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeAll();
    }, CLOSE_DELAY_MS);
  }, [closeAll]);

  useEffect(() => {
    const pop = rootPopoverRef.current;
    if (!pop) return;
    const onToggle = (e: Event) => {
      const te = e as ToggleEvent;
      if (te.newState === 'closed') {
        clearBridge();
        setOpenSubId(null);
        setOpen(false);
      } else {
        setOpen(true);
      }
    };
    pop.addEventListener('toggle', onToggle);
    return () => pop.removeEventListener('toggle', onToggle);
  }, [clearBridge]);

  useEffect(() => {
    const sub = submenuPopoverRef.current;
    if (!sub) return;
    if (open && openSubId) {
      if (!sub.matches(':popover-open')) {
        try {
          sub.showPopover();
        } catch {
          // ignore
        }
      }
    } else if (sub.matches(':popover-open')) {
      try {
        sub.hidePopover();
      } catch {
        // ignore
      }
    }
  }, [open, openSubId]);

  // Teardown: drop the bridge timer/attribute as well, otherwise the pending timer keeps a
  // reference to a detached submenu element and its `data-bridge` attribute leaks.
  useEffect(
    () => () => {
      clearTimers();
      clearBridge();
    },
    [clearBridge, clearTimers],
  );

  const activeSubParent = items.find((it) => it.id === openSubId && it.children && it.children.length > 0);

  const activateSubmenu = useCallback(
    (item: MenuLeafItem, btn: HTMLButtonElement) => {
      clearBridge();
      positionSubmenu(btn);
      setOpenSubId(item.id);
    },
    [clearBridge, positionSubmenu],
  );

  const startSafeTriangle = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      const sub = submenuPopoverRef.current;
      if (!sub || !openSubId) return;
      const rect = sub.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const leftSide = e.clientX < rect.left;
      const edgeX = leftSide ? rect.left : rect.right;
      const apex = { x: e.clientX, y: e.clientY };
      const topEdge = { x: edgeX, y: rect.top };
      const bottomEdge = { x: edgeX, y: rect.bottom };

      sub.style.setProperty('--tri-ax', `${apex.x}px`);
      sub.style.setProperty('--tri-ay', `${apex.y}px`);
      sub.style.setProperty('--tri-bx', `${topEdge.x}px`);
      sub.style.setProperty('--tri-by', `${topEdge.y}px`);
      sub.style.setProperty('--tri-cx', `${bottomEdge.x}px`);
      sub.style.setProperty('--tri-cy', `${bottomEdge.y}px`);
      sub.setAttribute('data-bridge', 'true');

      if (bridgeRef.current?.timer) window.clearTimeout(bridgeRef.current.timer);
      const timer = window.setTimeout(() => {
        clearBridge();
      }, BRIDGE_TIMEOUT_MS);

      bridgeRef.current = {
        apex,
        topEdge,
        bottomEdge,
        lastX: e.clientX,
        leftSide,
        timer,
      };
    },
    [clearBridge, openSubId],
  );

  const handleParentItemPointerEnter = (item: MenuLeafItem, e: React.PointerEvent<HTMLButtonElement>) => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    const bridge = bridgeRef.current;
    if (bridge && openSubId && openSubId !== item.id) {
      const pt = { x: e.clientX, y: e.clientY };
      const movingToward = bridge.leftSide ? pt.x >= bridge.lastX : pt.x <= bridge.lastX;
      if (movingToward && pointInTriangle(pt, bridge.apex, bridge.topEdge, bridge.bottomEdge)) {
        // Inside Safe Triangle: hold current submenu B open!
        return;
      }
      clearBridge();
    }

    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    const btn = e.currentTarget;
    openTimerRef.current = window.setTimeout(() => {
      if (item.children && item.children.length > 0) {
        activateSubmenu(item, btn);
      } else {
        setOpenSubId(null);
      }
    }, OPEN_DELAY_MS);
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const container = e.currentTarget;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-menuitem="true"]'));
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeAll();
      triggerRef.current?.focus();
    } else if (e.key === 'ArrowDown' && buttons.length > 0) {
      e.preventDefault();
      buttons[(idx + 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'ArrowUp' && buttons.length > 0) {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'Home' && buttons.length > 0) {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === 'End' && buttons.length > 0) {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (e.key === 'ArrowRight' && idx >= 0) {
      const focusedItem = items[idx];
      if (focusedItem?.children && focusedItem.children.length > 0) {
        e.preventDefault();
        activateSubmenu(focusedItem, buttons[idx]);
        window.setTimeout(() => {
          submenuPopoverRef.current?.querySelector<HTMLButtonElement>('button[data-menuitem="true"]')?.focus();
        }, 16);
      }
    }
  };

  return (
    <div
      className="relative inline-flex items-center"
      onPointerEnter={scheduleOpen}
      onPointerLeave={scheduleClose}
    >
      <button
        ref={triggerRef}
        type="button"
        id={`${menuId}-trigger`}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-[8px] text-[13px] font-medium transition-colors cursor-pointer ${
          active || open
            ? 'text-[var(--text)] bg-[var(--surface)]'
            : 'text-[var(--text-2)] hover:text-[var(--text)]'
        } ${triggerClassName}`}
        onClick={() => {
          if (onDirectClick && items.length === 1 && !items[0].children) {
            closeAll();
            onDirectClick();
          } else if (open) {
            closeAll();
          } else {
            openMenuImmediate();
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            openMenuImmediate();
            window.setTimeout(() => {
              rootPopoverRef.current?.querySelector<HTMLButtonElement>('button[data-menuitem="true"]')?.focus();
            }, 16);
          }
        }}
      >
        <span className={labelClassName}>{label}</span>
        <AppIcon name="chevronDown" className="shrink-0" />
      </button>

      <div
        ref={rootPopoverRef}
        id={menuId}
        popover="auto"
        className="mp-popover-menu"
        style={{ position: 'fixed', left: rootPos.left, top: rootPos.top }}
        onPointerEnter={() => {
          if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
          }
        }}
        onPointerLeave={scheduleClose}
      >
        <div
          role="menu"
          aria-labelledby={`${menuId}-trigger`}
          className="flex flex-col gap-1"
          onKeyDown={handleMenuKeyDown}
          onPointerMove={(e) => {
            const bridge = bridgeRef.current;
            if (bridge) {
              const pt = { x: e.clientX, y: e.clientY };
              if (!pointInTriangle(pt, bridge.apex, bridge.topEdge, bridge.bottomEdge)) {
                clearBridge();
              } else {
                bridge.lastX = e.clientX;
              }
            }
          }}
        >
          {items.map((item) => {
            const hasSub = Boolean(item.children && item.children.length > 0);
            const isSubOpen = openSubId === item.id;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  subTriggerEls.current[item.id] = el;
                }}
                type="button"
                role="menuitem"
                data-menuitem="true"
                aria-haspopup={hasSub ? 'menu' : undefined}
                aria-expanded={hasSub ? isSubOpen : undefined}
                className={`flex items-center justify-between gap-3 w-full px-3 py-2 rounded-[8px] text-[13px] text-left cursor-pointer transition-colors ${
                  isSubOpen
                    ? 'bg-[var(--surface-2)] text-[var(--text)] font-medium'
                    : 'text-[var(--text)] hover:bg-[var(--surface-2)]'
                }`}
                onPointerEnter={(e) => handleParentItemPointerEnter(item, e)}
                onPointerLeave={(e) => {
                  if (hasSub && isSubOpen) {
                    startSafeTriangle(e);
                  }
                }}
                onClick={() => {
                  if (hasSub) {
                    const btn = subTriggerEls.current[item.id];
                    if (btn) activateSubmenu(item, btn);
                  } else {
                    item.onSelect?.();
                    closeAll();
                  }
                }}
              >
                <span className="inline-flex items-center gap-2">
                  {item.icon && <AppIcon name={item.icon} />}
                  <span>{item.label}</span>
                </span>
                {hasSub && <AppIcon name="chevronRight" className="text-[var(--ink-muted)]" />}
              </button>
            );
          })}
        </div>
      </div>

      {/* Level-2 Submenu Popover with Safe Triangle CSS bridge */}
      <div
        ref={submenuPopoverRef}
        popover="manual"
        className="mp-popover-menu"
        style={{ position: 'fixed', left: subPos.left, top: subPos.top }}
        onPointerEnter={() => {
          if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
          }
          clearBridge();
        }}
        onPointerLeave={scheduleClose}
      >
        {activeSubParent && (
          <div
            role="menu"
            className="flex flex-col gap-1"
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                const prevId = activeSubParent.id;
                setOpenSubId(null);
                subTriggerEls.current[prevId]?.focus();
              } else {
                handleMenuKeyDown(e);
              }
            }}
          >
            {activeSubParent.children!.map((sub) => (
              <button
                key={sub.id}
                type="button"
                role="menuitem"
                data-menuitem="true"
                className="flex items-center gap-2 w-full px-3 py-2 rounded-[8px] text-[13px] text-[var(--text)] text-left hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                onClick={() => {
                  sub.onSelect?.();
                  closeAll();
                }}
              >
                {sub.icon && <AppIcon name={sub.icon} />}
                <span>{sub.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
