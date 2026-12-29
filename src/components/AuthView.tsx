import { useState } from 'react';
import type { FormEvent } from 'react';
import { Eye, EyeOff, LockKeyhole, ShieldCheck, TerminalSquare } from 'lucide-react';
import { apiRequest } from '../lib/api';
import type { ApiError } from '../shared/types';
import { RedlineMark } from './RedlineMark';

interface AuthViewProps {
  mode: 'setup' | 'login';
  passwordSource: 'env' | 'local' | 'none';
  onAuthenticated: (expiresAt: string, passwordSource: 'env' | 'local') => void;
}

export function AuthView({ mode, passwordSource, onAuthenticated }: AuthViewProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isSetup = mode === 'setup';

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (isSetup) {
      if (password.length < 10) {
        setError('Use at least 10 characters for your password.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (!password) {
      setError('Enter your password.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await apiRequest<{
        authenticated: boolean;
        expiresAt: string;
        passwordSource: 'env' | 'local';
      }>(isSetup ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        body: isSetup ? { password, confirmPassword } : { password },
      });
      onAuthenticated(result.expiresAt, result.passwordSource);
    } catch (err) {
      const apiErr = err as ApiError;
      setError(apiErr.error || 'Could not complete request.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#17191E] lg:grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
      {/* Editorial brand panel */}
      <aside className="relative flex flex-col justify-between overflow-hidden px-6 pb-10 pt-8 text-[#F4F1EA] sm:px-10 lg:px-14 lg:py-12">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-1 bg-[#D91E2A]"
        />
        <RedlineMark tone="light" />

        <div className="max-w-xl py-12 lg:py-0">
          <p className="eyebrow text-[#B6B9C2]">Self-hosted developer workspace</p>
          <h1 className="mt-4 text-[32px] font-semibold leading-[1.12] tracking-[-0.035em] sm:text-[40px]">
            Two coding agents.
            <br />
            One controlled workspace.
          </h1>
          <p className="mt-5 max-w-md text-base leading-7 text-[#C7C9D0]">
            Run OpenCode and Google Antigravity side by side inside an isolated Docker sandbox, with Git
            worktrees and review built in.
          </p>

          <ul className="mt-10 space-y-4 text-sm text-[#DDE0E5]">
            <li className="flex items-start gap-3">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#FCFBF8]/8 text-[#FF8A92]">
                <TerminalSquare className="h-4 w-4" aria-hidden="true" />
              </span>
              <span>
                <span className="block font-medium text-[#F4F1EA]">OpenCode and Antigravity in one shell</span>
                <span className="mt-0.5 block text-[#A9ADB7]">Switch agents per chat or run them in a structured group discussion.</span>
              </span>
            </li>
            <li className="flex items-start gap-3">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#FCFBF8]/8 text-[#FF8A92]">
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              </span>
              <span>
                <span className="block font-medium text-[#F4F1EA]">Isolated by default</span>
                <span className="mt-0.5 block text-[#A9ADB7]">Files stay in /workspace, with non-root execution, resource limits, and an internal-only sandbox.</span>
              </span>
            </li>
          </ul>
        </div>

        <p className="relative z-10 font-mono text-xs text-[#9297A3]">
          /workspace · docker sandbox · git worktrees
        </p>
      </aside>

      {/* Sign-in panel */}
      <main className="flex items-center justify-center bg-[#F4F3EF] px-5 py-10 sm:px-10 lg:px-14">
        <div className="w-full max-w-[420px]">
          <div className="mb-7 lg:hidden">
            <RedlineMark />
          </div>

          <div className="card p-6 sm:p-8">
            <span className="badge">
              <LockKeyhole className="h-3.5 w-3.5" aria-hidden="true" />
              Single-user instance
            </span>
            <h2 className="mt-5 text-2xl font-semibold tracking-[-0.025em] text-[#1B1E24]">
              {isSetup ? 'Create your admin password' : 'Sign in to Redline'}
            </h2>
            <p className="mt-2 text-sm leading-6 text-[#525866]">
              {isSetup
                ? 'Set the password for this instance. It is hashed with scrypt and stored on the server.'
                : passwordSource === 'env'
                  ? 'Enter the admin password configured in REDLINE_ADMIN_PASSWORD.'
                  : 'Enter your admin password to open your projects, chats, and sandbox tools.'}
            </p>

            <form onSubmit={handleSubmit} className="mt-7 space-y-5" noValidate>
              <div>
                <label htmlFor="redline-password" className="label">
                  {isSetup ? 'New password' : 'Password'}
                </label>
                <div className="relative mt-2">
                  <input
                    id="redline-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete={isSetup ? 'new-password' : 'current-password'}
                    required
                    minLength={isSetup ? 10 : undefined}
                    placeholder={isSetup ? 'At least 10 characters' : 'Enter your password'}
                    className="field pr-12"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="icon-button absolute right-1 top-1/2 -translate-y-1/2"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                {isSetup && (
                  <p className="mt-2 text-xs leading-5 text-[#5C6370]">Use a unique passphrase of 10 or more characters.</p>
                )}
              </div>

              {isSetup && (
                <div>
                  <label htmlFor="redline-password-confirm" className="label">
                    Confirm password
                  </label>
                  <input
                    id="redline-password-confirm"
                    type={showPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    autoComplete="new-password"
                    required
                    minLength={10}
                    placeholder="Re-enter your password"
                    className="field mt-2"
                  />
                </div>
              )}

              {error && (
                <p role="alert" className="alert-error">
                  {error}
                </p>
              )}

              <button type="submit" disabled={submitting} className="btn btn-primary min-h-[48px] w-full">
                {submitting
                  ? isSetup
                    ? 'Creating password...'
                    : 'Signing in...'
                  : isSetup
                    ? 'Save password and open workspace'
                    : 'Sign in to Redline'}
              </button>
            </form>
          </div>

          <p className="mt-5 text-center text-xs leading-5 text-[#5C6370]">
            Protected by rate limiting and a host-only, HttpOnly session cookie.
          </p>
        </div>
      </main>
    </div>
  );
}
