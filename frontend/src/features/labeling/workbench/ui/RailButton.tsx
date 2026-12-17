import { AppIcon } from '../../../../components/Icon';

export type IconName = Parameters<typeof AppIcon>[0]['name'];

export function RailButton({
  icon,
  label,
  shortcut,
  active = false,
  accent = false,
  badgeDot = false,
  disabled = false,
  onClick,
}: {
  icon: IconName;
  label: string;
  shortcut?: string;
  active?: boolean;
  accent?: boolean;
  badgeDot?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const tip = shortcut ? `${label} (${shortcut})` : label;
  return (
    <button
      type="button"
      disabled={disabled}
      title={tip}
      aria-label={tip}
      onClick={onClick}
      className={`relative w-[60px] py-1.5 px-1 rounded-[8px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
        active
          ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
          : accent
            ? 'text-[var(--ok)] hover:bg-[var(--ok-soft)]'
            : 'text-[var(--text-2)] hover:bg-[var(--surface)] hover:text-[var(--text)]'
      }`}
    >
      <AppIcon name={icon} color={active ? 'var(--accent-text)' : accent ? 'var(--ok)' : 'currentColor'} />
      <span className="leading-tight truncate max-w-full">{label}</span>
      {badgeDot && (
        <span
          className="absolute top-1.5 right-2 w-1.5 h-1.5 rounded-full bg-[var(--accent)]"
          aria-hidden="true"
        />
      )}
    </button>
  );
}
