import { useEffect, useId, useRef } from 'react';
import { AppIcon } from './Icon';

export function Modal({
  open,
  onClose,
  title,
  children,
  maxWidth = 680,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  maxWidth?: number;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        onClose();
      }
      pressedOutside = false;
    };
    const onCloseEvt = () => onClose();
    dlg.addEventListener('pointerdown', onDown);
    dlg.addEventListener('pointerup', onUp);
    dlg.addEventListener('close', onCloseEvt);
    return () => {
      dlg.removeEventListener('pointerdown', onDown);
      dlg.removeEventListener('pointerup', onUp);
      dlg.removeEventListener('close', onCloseEvt);
    };
  }, [onClose]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      className="mp-dialog"
      style={{ maxWidth: `min(${maxWidth}px, calc(100vw - 32px))` }}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as any)}
    >
      <div className="flex items-center justify-between px-6 py-5 border-b border-[var(--border)]">
        <h1 id={titleId} className="mp-title">
          {title}
        </h1>
        <button
          type="button"
          className="mp-btn mp-btn-ghost w-8 h-8 px-0"
          onClick={onClose}
          aria-label="关闭"
        >
          <AppIcon name="x" />
        </button>
      </div>
      <div className="p-6">{children}</div>
    </dialog>
  );
}
