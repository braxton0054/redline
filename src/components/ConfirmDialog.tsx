import { useEffect, useId, useState } from 'react';
import { X } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  requireTextMatch?: string;
  requireTextLabel?: string;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  requireTextMatch,
  requireTextLabel,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  const [typedValue, setTypedValue] = useState('');
  const titleId = useId();
  const inputId = useId();

  useEffect(() => {
    if (open) {
      setTypedValue('');
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, onCancel]);

  if (!open) {
    return null;
  }

  const canConfirm = requireTextMatch ? typedValue.trim() === requireTextMatch : true;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2937]/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={() => {
        if (!busy) {
          onCancel();
        }
      }}
    >
      <div
        className="w-full max-w-md border border-[#E5E7EB] bg-white p-6"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id={titleId} className="text-lg font-semibold text-[#1F2937]">
            {title}
          </h2>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            aria-label="Close dialog"
            className="flex min-h-[48px] min-w-[48px] -mr-2 -mt-2 items-center justify-center text-[#4B5563] hover:text-[#1F2937] disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-2 text-sm leading-6 text-[#4B5563]">{description}</p>

        {requireTextMatch && (
          <div className="mt-5">
            <label htmlFor={inputId} className="block text-sm font-medium text-[#1F2937]">
              {requireTextLabel || `Type ${requireTextMatch} to confirm`}
            </label>
            <input
              id={inputId}
              type="text"
              value={typedValue}
              onChange={(event) => setTypedValue(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder={requireTextMatch}
              className="mt-2 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 font-mono text-sm text-[#1F2937] placeholder:text-[#6B7280] focus:border-[#D91E2A] focus:outline-none"
            />
          </div>
        )}

        {error && (
          <p role="alert" className="mt-4 border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]">
            {error}
          </p>
        )}

        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-5 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!canConfirm || busy}
            className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-white px-5 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
