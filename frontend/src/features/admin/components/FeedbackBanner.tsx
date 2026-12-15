import type { Feedback } from './types';

export function FeedbackBanner({ feedback }: { feedback: Feedback }) {
  return (
    <div
      className={`rounded-[8px] px-4 py-2.5 text-[13px] ${
        feedback.tone === 'ok'
          ? 'bg-[var(--ok-soft)] text-[var(--ok)]'
          : 'bg-[var(--danger-soft)] text-[var(--danger-text)]'
      }`}
    >
      {feedback.text}
    </div>
  );
}
