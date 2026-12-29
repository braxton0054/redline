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
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#17191E]/50 backdrop-blur-[2px] p-4"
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
        className="w-full max-w-md card rounded-2xl p-6 shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id={titleId} className="text-lg font-semibold text-[#1B1E24]">
            {title}
          </h2>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            aria-label="Close dialog"
            className="icon-button -mr-2 -mt-2"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-2 text-sm leading-6 text-[#525866]">{description}</p>

        {requireTextMatch && (
          <div className="mt-5">
            <label htmlFor={inputId} className="block text-sm font-medium text-[#1B1E24]">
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
              className="field font-mono text-sm"
            />
          </div>
        )}

        {error && (
          <p role="alert" className="mt-4 alert-error">
            {error}
          </p>
        )}

        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="btn btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!canConfirm || busy}
            className="btn btn-danger"
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
