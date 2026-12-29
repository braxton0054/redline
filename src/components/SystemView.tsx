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
    <div className="space-y-10">
      <div className="flex flex-col gap-5 border-b border-[#E5E7EB] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#1F2937] sm:text-3xl">
            Sandbox
          </h1>
          <p className="mt-1 text-sm text-[#4B5563]">
            Runtime isolation, installed tools, OpenCode <span className="font-mono">/doc</span>, and Antigravity <span className="font-mono">--help</span> checks.
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex min-h-[48px] shrink-0 items-center justify-center gap-2 whitespace-nowrap bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          {loading ? 'Checking...' : 'Check connection'}
        </button>
      </div>

      {loading && !health ? (
        <div className="space-y-4" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-24 animate-pulse border border-[#E5E7EB] bg-[#F7F7F8]" />
          ))}
        </div>
      ) : error && !health ? (
        <div role="alert" className="border border-[#D91E2A]/30 bg-white p-6 sm:p-8">
          <p className="text-sm font-medium text-[#D91E2A]">
            {error.code === 'SANDBOX_NOT_CONFIGURED' ? 'Not configured' : 'Connection failed'}
          </p>
          <p className="mt-2 text-sm leading-6 text-[#4B5563]">{error.error}</p>
          <dl className="mt-6 divide-y divide-[#E5E7EB] border-t border-[#E5E7EB] text-sm">
            <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
              <dt className="text-[#4B5563]">App configuration</dt>
              <dd className="font-mono text-xs text-[#1F2937]">
                {sandboxConfigured ? 'SANDBOX_URL and SANDBOX_SECRET set' : 'Missing env vars'}
              </dd>
            </div>
            <div className="flex flex-col gap-1 py-3 sm:flex-row sm:justify-between">
              <dt className="text-[#4B5563]">Expected sandbox API</dt>
              <dd className="font-mono text-xs text-[#1F2937]">
                /internal/health · /internal/opencode/doc · /internal/agy/status
              </dd>
            </div>
          </dl>
        </div>
      ) : health ? (
        <>
          <section aria-label="Container runtime">
            <h2 className="pb-4 text-base font-semibold text-[#1F2937]">Sandbox container</h2>
            <dl className="divide-y divide-[#E5E7EB] border border-[#E5E7EB] bg-white text-sm">
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#4B5563]">Status</dt>
                <dd className="font-medium text-[#1F2937]">
                  Connected · checked {formatRelativeDate(health.checkedAt)}
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#4B5563]">User / Group ID</dt>
                <dd className="font-mono text-xs text-[#1F2937] tabular-nums">
                  {health.runtime.uid ?? 'unknown'}:{health.runtime.gid ?? 'unknown'} ·{' '}
                  {health.runtime.nonRoot === true
                    ? 'Non-root enforced'
                    : health.runtime.nonRoot === false
                      ? 'Warning: running as root'
                      : 'Unknown'}
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#4B5563]">Memory / CPUs / Uptime</dt>
                <dd className="font-mono text-xs text-[#1F2937] tabular-nums">
                  {health.runtime.memoryRssMb} MB RSS · {health.runtime.cpuCount} CPUs ·{' '}
                  {formatUptime(health.uptimeSeconds)}
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#4B5563]">Workspace</dt>
                <dd className="font-mono text-xs text-[#1F2937] tabular-nums">
                  {health.workspace.path} · {health.workspace.projectCount} projects ·{' '}
                  {health.workspace.writable ? 'Writable' : 'Read-only'}
                </dd>
              </div>
            </dl>
          </section>

          <section aria-label="Installed tools">
            <h2 className="pb-4 text-base font-semibold text-[#1F2937]">Installed tools</h2>
            <div className="overflow-x-auto border border-[#E5E7EB]">
              <table className="w-full min-w-[480px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-[#E5E7EB] bg-[#F7F7F8] text-xs font-medium text-[#4B5563]">
                    <th className="px-5 py-3">Tool</th>
                    <th className="px-5 py-3">Status</th>
                    <th className="px-5 py-3">Version</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E7EB]">
                  {Object.entries(health.tools).map(([name, info]) => (
                    <tr key={name} className="bg-white">
                      <td className="px-5 py-3.5 font-mono text-sm font-medium text-[#1F2937]">
                        {name}
                      </td>
                      <td className="px-5 py-3.5 text-[#1F2937]">
                        {info.installed ? 'Installed' : 'Missing'}
                      </td>
                      <td className="px-5 py-3.5 font-mono text-xs text-[#4B5563]">
                        {info.version || info.error || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section aria-label="OpenCode server and OpenAPI spec">
            <h2 className="pb-4 text-base font-semibold text-[#1F2937]">
              opencode serve &amp; /doc API spec
            </h2>
            <dl className="divide-y divide-[#E5E7EB] border border-[#E5E7EB] bg-white text-sm">
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#4B5563]">Process</dt>
                <dd className="text-[#1F2937]">
                  {health.opencodeServer.running ? 'Running' : 'Stopped'} ·{' '}
                  {health.opencodeServer.passwordConfigured
                    ? 'OPENCODE_SERVER_PASSWORD set'
                    : 'Missing password'}
                </dd>
              </div>
              {health.opencodeServer.lastError && (
                <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                  <dt className="text-[#4B5563]">Last error</dt>
                  <dd className="font-mono text-xs text-[#991B1B]">{health.opencodeServer.lastError}</dd>
                </div>
              )}
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#4B5563]">OpenAPI /doc</dt>
                <dd className="font-mono text-xs text-[#1F2937] tabular-nums">
                  {openApiDoc?.reachable
                    ? `Reachable · OpenAPI ${openApiDoc.openapiVersion || 'unknown'} · ${openApiDoc.pathCount} paths`
                    : openApiDoc?.error || 'Unreachable'}
                </dd>
              </div>
              {openApiDoc?.reachable && (
                <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                  <dt className="text-[#4B5563]">Verified endpoints</dt>
                  <dd className="font-mono text-xs text-[#1F2937]">
                    {Object.entries(openApiDoc.endpoints)
                      .map(([k, v]) => `${k}: ${v ? 'yes' : 'no'}`)
                      .join(' · ')}
                  </dd>
                </div>
              )}
            </dl>
          </section>

          <section aria-label="Antigravity CLI flags and auth">
            <h2 className="pb-4 text-base font-semibold text-[#1F2937]">
              Google Antigravity CLI (agy) checks
            </h2>
            <dl className="divide-y divide-[#E5E7EB] border border-[#E5E7EB] bg-white text-sm">
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#4B5563]">Login status</dt>
                <dd className="text-[#1F2937]">
                  {agyStatus
                    ? agyStatus.signedIn
                      ? 'Connected to Google'
                      : 'Signed out'
                    : 'Unavailable'}
                </dd>
              </div>
              {agyStatus?.helpFlags.checked && (
                <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                  <dt className="text-[#4B5563]">Flags from agy --help</dt>
                  <dd className="font-mono text-xs text-[#1F2937]">
                    -p: {agyStatus.helpFlags.hasPrintFlag ? 'yes' : 'no'} · stream-json:{' '}
                    {agyStatus.helpFlags.hasStreamJson ? 'yes' : 'no'} · --conversation:{' '}
                    {agyStatus.helpFlags.hasConversationFlag ? 'yes' : 'no'} · -c:{' '}
                    {agyStatus.helpFlags.hasContinueFlag ? 'yes' : 'no'} · --no-browser:{' '}
                    {agyStatus.helpFlags.hasNoBrowserFlag ? 'yes' : 'no'}
                  </dd>
                </div>
              )}
              {agyStatus && (
                <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                  <dt className="text-[#4B5563]">Permissions</dt>
                  <dd className="font-mono text-xs text-[#1F2937]">
                    mode={agyStatus.permissions.mode} · shell=
                    {agyStatus.permissions.allowShellInWorkspace ? 'allowed' : 'denied'}
                  </dd>
                </div>
              )}
            </dl>
          </section>
        </>
      ) : null}
    </div>
  );
}
