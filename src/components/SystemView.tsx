import { RefreshCw } from 'lucide-react';
import { formatRelativeDate, formatUptime } from '../lib/api';
import type { AgyStatus, ApiError, OpenApiDocSummary, SandboxHealth } from '../shared/types';

interface SystemViewProps {
  health: SandboxHealth | null;
  openApiDoc: OpenApiDocSummary | null;
  agyStatus: AgyStatus | null;
  loading: boolean;
  error: ApiError | null;
  sandboxConfigured: boolean;
  onRefresh: () => void;
}

export function SystemView({
  health,
  openApiDoc,
  agyStatus,
  loading,
  error,
  sandboxConfigured,
  onRefresh,
}: SystemViewProps) {
  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="eyebrow">Runtime health</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-[-0.03em] text-[#1B1E24] sm:text-[32px]">
            Sandbox
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-6 text-[#525866]">
            Runtime isolation, installed tools, OpenCode /doc, and Antigravity CLI checks inside redline-sandbox.
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="btn btn-primary w-fit shrink-0"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          {loading ? 'Checking...' : 'Check connection'}
        </button>
      </header>

      {loading && !health ? (
        <div className="space-y-4" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-28 animate-pulse rounded-2xl border border-[#E3E0D8] bg-[#F5F3EE]" />
          ))}
        </div>
      ) : error && !health ? (
        <div role="alert" className="card p-6 sm:p-8">
          <span className="badge badge-error">
            {error.code === 'SANDBOX_NOT_CONFIGURED' ? 'Not configured' : 'Connection failed'}
          </span>
          <h2 className="mt-4 text-lg font-semibold tracking-[-0.02em] text-[#1B1E24]">
            Unable to reach the sandbox
          </h2>
          <p className="mt-2 text-sm leading-6 text-[#525866]">{error.error}</p>
          <dl className="mt-6 divide-y divide-[#E3E0D8] border-t border-[#E3E0D8] text-sm">
            <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
              <dt className="text-[#525866]">App configuration</dt>
              <dd className="font-mono text-xs text-[#1B1E24]">
                {sandboxConfigured ? 'SANDBOX_URL and SANDBOX_SECRET set' : 'Missing env vars'}
              </dd>
            </div>
            <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
              <dt className="text-[#525866]">Expected sandbox API</dt>
              <dd className="font-mono text-xs text-[#1B1E24]">
                /internal/health · /internal/opencode/doc · /internal/agy/status
              </dd>
            </div>
          </dl>
        </div>
      ) : health ? (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
          <section aria-label="Container runtime" className="card p-5 sm:p-6 xl:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
              <div>
                <h2 className="text-base font-semibold text-[#1B1E24]">Sandbox container</h2>
                <p className="mt-0.5 text-sm text-[#525866]">Live runtime limits and workspace access.</p>
              </div>
              <span className="badge badge-success">
                <span className="h-1.5 w-1.5 rounded-full bg-[#16A34A]" aria-hidden="true" />
                Connected · checked {formatRelativeDate(health.checkedAt)}
              </span>
            </div>
            <dl className="divide-y divide-[#E3E0D8] border-t border-[#E3E0D8] text-sm">
              <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">User / Group ID</dt>
                <dd className="font-mono text-xs text-[#1B1E24] tabular-nums">
                  {health.runtime.uid ?? 'unknown'}:{health.runtime.gid ?? 'unknown'} ·{' '}
                  {health.runtime.nonRoot === true
                    ? 'Non-root enforced'
                    : health.runtime.nonRoot === false
                      ? 'Warning: running as root'
                      : 'Unknown'}
                </dd>
              </div>
              <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">Memory / CPUs / Uptime</dt>
                <dd className="font-mono text-xs text-[#1B1E24] tabular-nums">
                  {health.runtime.memoryRssMb} MB RSS · {health.runtime.cpuCount} CPUs ·{' '}
                  {formatUptime(health.uptimeSeconds)}
                </dd>
              </div>
              <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">Workspace</dt>
                <dd className="font-mono text-xs text-[#1B1E24] tabular-nums">
                  {health.workspace.path} · {health.workspace.projectCount} projects ·{' '}
                  {health.workspace.writable ? 'Writable' : 'Read-only'}
                </dd>
              </div>
            </dl>
          </section>

          <section aria-label="Installed tools" className="card p-5 sm:p-6">
            <h2 className="text-base font-semibold text-[#1B1E24]">Installed tools</h2>
            <p className="mt-0.5 text-sm text-[#525866]">Binaries available on the sandbox PATH.</p>
            <div className="mt-4 overflow-x-auto rounded-xl border border-[#E3E0D8]">
              <table className="w-full min-w-[400px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-[#E3E0D8] bg-[#F5F3EE] text-xs font-medium text-[#525866]">
                    <th className="px-4 py-2.5">Tool</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5">Version</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E3E0D8]">
                  {Object.entries(health.tools).map(([name, info]) => (
                    <tr key={name} className="bg-[#FCFBF8]">
                      <td className="px-4 py-3 font-mono text-sm font-medium text-[#1B1E24]">{name}</td>
                      <td className="px-4 py-3">
                        <span className={`badge ${info.installed ? 'badge-success' : 'badge-error'}`}>
                          {info.installed ? 'Installed' : 'Missing'}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-[#525866]">
                        {info.version || info.error || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section aria-label="OpenCode server and OpenAPI spec" className="card p-5 sm:p-6">
            <h2 className="text-base font-semibold text-[#1B1E24]">opencode serve &amp; /doc API spec</h2>
            <p className="mt-0.5 text-sm text-[#525866]">Internal OpenCode server used for chat and group turns.</p>
            <dl className="mt-4 divide-y divide-[#E3E0D8] border-t border-[#E3E0D8] text-sm">
              <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">Process</dt>
                <dd className="text-[#1B1E24]">
                  {health.opencodeServer.running ? 'Running' : 'Stopped'} ·{' '}
                  {health.opencodeServer.passwordConfigured ? 'OPENCODE_SERVER_PASSWORD set' : 'Missing password'}
                </dd>
              </div>
              {health.opencodeServer.lastError && (
                <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                  <dt className="text-[#525866]">Last error</dt>
                  <dd className="font-mono text-xs text-[#B91C1C]">{health.opencodeServer.lastError}</dd>
                </div>
              )}
              <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">OpenAPI /doc</dt>
                <dd className="font-mono text-xs text-[#1B1E24] tabular-nums">
                  {openApiDoc?.reachable
                    ? `Reachable · OpenAPI ${openApiDoc.openapiVersion || 'unknown'} · ${openApiDoc.pathCount} paths`
                    : openApiDoc?.error || 'Unreachable'}
                </dd>
              </div>
              {openApiDoc?.reachable && (
                <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                  <dt className="text-[#525866]">Verified endpoints</dt>
                  <dd className="font-mono text-xs text-[#1B1E24]">
                    {Object.entries(openApiDoc.endpoints)
                      .map(([k, v]) => `${k}: ${v ? 'yes' : 'no'}`)
                      .join(' · ')}
                  </dd>
                </div>
              )}
            </dl>
          </section>

          <section aria-label="Antigravity CLI flags and auth" className="card p-5 sm:p-6">
            <h2 className="text-base font-semibold text-[#1B1E24]">Google Antigravity CLI (agy) checks</h2>
            <p className="mt-0.5 text-sm text-[#525866]">Authentication and headless permission state.</p>
            <dl className="mt-4 divide-y divide-[#E3E0D8] border-t border-[#E3E0D8] text-sm">
              <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">Login status</dt>
                <dd>
                  {agyStatus ? (
                    <span className={`badge ${agyStatus.signedIn ? 'badge-success' : 'badge-warning'}`}>
                      {agyStatus.signedIn ? 'Connected to Google' : 'Signed out'}
                    </span>
                  ) : (
                    <span className="badge">Unavailable</span>
                  )}
                </dd>
              </div>
              {agyStatus?.helpFlags.checked && (
                <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                  <dt className="text-[#525866]">Flags from agy --help</dt>
                  <dd className="font-mono text-xs text-[#1B1E24]">
                    -p: {agyStatus.helpFlags.hasPrintFlag ? 'yes' : 'no'} · stream-json:{' '}
                    {agyStatus.helpFlags.hasStreamJson ? 'yes' : 'no'} · --conversation:{' '}
                    {agyStatus.helpFlags.hasConversationFlag ? 'yes' : 'no'} · -c:{' '}
                    {agyStatus.helpFlags.hasContinueFlag ? 'yes' : 'no'} · --no-browser:{' '}
                    {agyStatus.helpFlags.hasNoBrowserFlag ? 'yes' : 'no'}
                  </dd>
                </div>
              )}
              {agyStatus && (
                <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
                  <dt className="text-[#525866]">Permissions</dt>
                  <dd className="font-mono text-xs text-[#1B1E24]">
                    mode={agyStatus.permissions.mode} · shell=
                    {agyStatus.permissions.allowShellInWorkspace ? 'allowed' : 'denied'}
                  </dd>
                </div>
              )}
            </dl>
          </section>
        </div>
      ) : null}
    </div>
  );
}
