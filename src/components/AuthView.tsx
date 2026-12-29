import { useState } from 'react';
import type { FormEvent } from 'react';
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
    <div className="flex min-h-screen flex-col items-center justify-center bg-white px-6 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-10">
          <RedlineMark />
        </div>

        <h1 className="text-2xl font-semibold tracking-tight text-[#1F2937]">
          {isSetup ? 'Create your admin password' : 'Sign in to Redline'}
        </h1>
        <p className="mt-2 text-sm leading-6 text-[#4B5563]">
          {isSetup
            ? 'Set the single-user password for this instance. It is hashed with scrypt and stored on the server.'
            : passwordSource === 'env'
              ? 'Sign in with the password configured in REDLINE_ADMIN_PASSWORD.'
              : 'Enter your password to open your projects and OpenCode chat.'}
        </p>

        <form onSubmit={handleSubmit} className="mt-8 space-y-5" noValidate>
          <div>
            <label htmlFor="redline-password" className="block text-sm font-medium text-[#1F2937]">
              {isSetup ? 'New password' : 'Password'}
            </label>
            <input
              id="redline-password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={isSetup ? 'new-password' : 'current-password'}
              required
              minLength={isSetup ? 10 : undefined}
              placeholder={isSetup ? 'Minimum 10 characters' : 'Enter password'}
              className="mt-2 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 text-base text-[#1F2937] placeholder:text-[#6B7280] focus:border-[#D91E2A] focus:outline-none"
            />
          </div>

          {isSetup && (
            <div>
              <label
                htmlFor="redline-password-confirm"
                className="block text-sm font-medium text-[#1F2937]"
              >
                Confirm password
              </label>
              <input
                id="redline-password-confirm"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                required
                minLength={10}
                placeholder="Re-enter password"
                className="mt-2 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 text-base text-[#1F2937] placeholder:text-[#6B7280] focus:border-[#D91E2A] focus:outline-none"
              />
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]"
            >
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="min-h-[48px] w-full bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting
              ? isSetup
                ? 'Creating password...'
                : 'Signing in...'
              : isSetup
                ? 'Save password and continue'
                : 'Sign in'}
          </button>
        </form>

        <p className="mt-8 text-xs leading-5 text-[#6B7280]">
          Protected by rate limiting and a host-only, HttpOnly session cookie.
        </p>
      </div>
    </div>
  );
}
