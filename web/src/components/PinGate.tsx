import { type FormEvent, type ReactElement, useId, useState } from 'react';
import { Lock } from 'lucide-react';

export interface PinGateProps {
  onSubmit: (pin: string) => Promise<boolean>;
  externalError?: string | null;
}

/**
 * Full-screen dark frosted PIN authentication card displayed before
 * opening the live stream or control WebSocket when PIN protection is enabled.
 */
export function PinGate(props: PinGateProps): ReactElement {
  const { onSubmit, externalError = null } = props;
  const inputId = useId();
  const [pin, setPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const errorMessage = externalError ?? localError;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || pin.trim().length === 0) {
      return;
    }

    setSubmitting(true);
    setLocalError(null);
    try {
      const ok = await onSubmit(pin);
      if (!ok) {
        setLocalError('Incorrect PIN. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-dvh w-screen items-center justify-center bg-[#080b10] bg-[radial-gradient(ellipse_at_top,_rgba(56,189,248,0.12),_transparent_60%)] px-4">
      <div className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-950/85 p-6 shadow-2xl backdrop-blur-md">
        <div className="mb-5 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-slate-800 bg-slate-900">
            <Lock className="h-5 w-5 text-sky-400" />
          </div>
          <h1 className="text-lg font-semibold text-slate-50">
            CamBot Access
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Enter your access PIN to unlock the live camera deck.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor={inputId}
              className="block text-xs font-medium text-slate-300"
            >
              Access PIN
            </label>
            <input
              id={inputId}
              type="password"
              inputMode="numeric"
              autoComplete="current-password"
              autoFocus
              value={pin}
              onChange={(event) => {
                setPin(event.target.value);
                if (localError) {
                  setLocalError(null);
                }
              }}
              placeholder="Enter PIN"
              className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
            />
          </div>

          {errorMessage ? (
            <p
              role="alert"
              className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-300"
            >
              {errorMessage}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={submitting || pin.trim().length === 0}
            className="w-full rounded-xl bg-sky-400 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? 'Verifying…' : 'Unlock Camera'}
          </button>
        </form>
      </div>
    </main>
  );
}
