import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Monitor, RefreshCw, Smartphone } from 'lucide-react';
import { apiRequest } from '../lib/api';
import type {
  ApiError,
  DevServerLogEntry,
  DevServerLogsResponse,
  DevServersResponse,
  DevServerSummary,
  PreviewConfigResponse,
  PreviewTicketResponse,
  ProjectEntry,
} from '../shared/types';
import { ConfirmDialog } from './ConfirmDialog';

interface PreviewViewProps {
  projects: ProjectEntry[];
  selectedProject: string;
  onSelectProject: (name: string) => void;
  onOpenNewProject: () => void;
  onUnauthorized: () => void;
}

type ViewportMode = 'desktop' | 'phone';

export function PreviewView({
  projects,
  selectedProject,
  onSelectProject,
  onOpenNewProject,
  onUnauthorized,
}: PreviewViewProps) {
  const [config, setConfig] = useState<PreviewConfigResponse | null>(null);
  const [servers, setServers] = useState<DevServerSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [viewport, setViewport] = useState<ViewportMode>('desktop');
  const [iframeUrl, setIframeUrl] = useState<string | null>(null);
  const [ticketLoading, setTicketLoading] = useState(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [newTabUrl, setNewTabUrl] = useState<string | null>(null);

  const [busyAction, setBusyAction] = useState<'start' | 'stop' | 'revoke' | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<DevServerLogEntry[]>([]);
  const lastLogSeqRef = useRef(0);

  const loadState = useCallback(async () => {
    setError(null);
    try {
      const [cfgRes, srvRes] = await Promise.allSettled([
        apiRequest<PreviewConfigResponse>('/api/preview/config'),
        apiRequest<DevServersResponse>('/api/dev-servers'),
      ]);

      if (cfgRes.status === 'fulfilled') {
        setConfig(cfgRes.value);
      } else {
        const apiErr = cfgRes.reason as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setError(apiErr.error || 'Could not load preview configuration.');
      }

      if (srvRes.status === 'fulfilled') {
        setServers(srvRes.value.servers || []);
      } else {
        const apiErr = srvRes.reason as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
      }
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void loadState();
    const timer = setInterval(() => {
      void loadState();
    }, 5000);
    return () => clearInterval(timer);
  }, [loadState]);

  const activeServer = servers.find((srv) => srv.project === selectedProject) || null;
  const isServerRunning =
    activeServer && (activeServer.status === 'running' || activeServer.status === 'starting');

  const mintPreviewTicket = useCallback(
    async (project: string, target: 'both' | 'iframe' | 'tab' = 'both') => {
      if (target !== 'tab') {
        setTicketLoading(true);
        setTicketError(null);
      }
      try {
        if (target === 'both') {
          const [frameTicket, tabTicket] = await Promise.all([
            apiRequest<PreviewTicketResponse>('/api/preview/ticket', {
              method: 'POST',
              body: { project },
            }),
            apiRequest<PreviewTicketResponse>('/api/preview/ticket', {
              method: 'POST',
              body: { project },
            }),
          ]);
          setIframeUrl(frameTicket.authUrl);
          setNewTabUrl(tabTicket.authUrl);
        } else {
          const ticket = await apiRequest<PreviewTicketResponse>('/api/preview/ticket', {
            method: 'POST',
            body: { project },
          });
          if (target === 'iframe') setIframeUrl(ticket.authUrl);
          else setNewTabUrl(ticket.authUrl);
        }
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        if (target !== 'tab') {
          setTicketError(apiErr.error || 'Could not authenticate preview session.');
          setIframeUrl(null);
        }
      } finally {
        if (target !== 'tab') {
          setTicketLoading(false);
        }
      }
    },
    [onUnauthorized]
  );

  // Automatically mint fresh preview tickets whenever a running project is selected on a configured preview domain.
  useEffect(() => {
    setIframeUrl(null);
    setNewTabUrl(null);
    setTicketError(null);
    if (!selectedProject || !config?.configured || !isServerRunning) {
      return;
    }
    void mintPreviewTicket(selectedProject, 'both');
  }, [selectedProject, config?.configured, isServerRunning, mintPreviewTicket]);

  // Poll logs when the log drawer is open.
  useEffect(() => {
    if (!logsOpen || !selectedProject) return;
    lastLogSeqRef.current = 0;
    setLogs([]);

    const fetchLogs = async (reset: boolean) => {
      try {
        const since = reset ? 0 : lastLogSeqRef.current;
        const data = await apiRequest<DevServerLogsResponse>(
          `/api/dev-servers/${encodeURIComponent(selectedProject)}/logs?since=${since}`
        );
        if (reset) {
          setLogs(data.logs);
        } else if (data.logs.length > 0) {
          setLogs((prev) => [...prev, ...data.logs].slice(-500));
        }
        const newest = data.logs[data.logs.length - 1];
        if (newest) lastLogSeqRef.current = newest.seq;
      } catch {
        // Ignore transient polling failures
      }
    };

    void fetchLogs(true);
    const timer = setInterval(() => {
      void fetchLogs(false);
    }, 2000);
    return () => clearInterval(timer);
  }, [logsOpen, selectedProject]);

  async function handleStartServer() {
    if (!selectedProject) return;
    setBusyAction('start');
    setError(null);
    try {
      await apiRequest<{ server: DevServerSummary }>(
        `/api/dev-servers/${encodeURIComponent(selectedProject)}/start`,
        { method: 'POST', body: {} }
      );
      await loadState();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setError(apiErr.error || 'Could not start dev server.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleStopServer() {
    if (!selectedProject) return;
    setBusyAction('stop');
    setError(null);
    try {
      await apiRequest<{ ok: boolean }>(
        `/api/dev-servers/${encodeURIComponent(selectedProject)}/stop`,
        { method: 'POST' }
      );
      setIframeUrl(null);
      setNewTabUrl(null);
      await loadState();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setError(apiErr.error || 'Could not stop dev server.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevokePreviewSessions() {
    setBusyAction('revoke');
    setRevokeError(null);
    try {
      await apiRequest<{ ok: boolean }>('/api/preview/revoke', { method: 'POST' });
      setIframeUrl(null);
      setNewTabUrl(null);
      setRevokeOpen(false);
      await loadState();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        setRevokeOpen(false);
        onUnauthorized();
        return;
      }
      setRevokeError(apiErr.error || 'Could not lock preview sessions.');
    } finally {
      setBusyAction(null);
    }
  }

  const canShowFrame = Boolean(config?.configured && selectedProject && isServerRunning && iframeUrl);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-5 border-b border-[#E5E7EB] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#1F2937] sm:text-3xl">
            Preview
          </h1>
          <p className="mt-1 text-sm text-[#4B5563]">
            {config?.previewHost ? (
              <>
                Isolated reverse proxy on{' '}
                <span className="font-mono text-[#1F2937]">{config.previewHost}</span> with WebSocket HMR and separate preview authentication.
              </>
            ) : (
              'Isolated reverse proxy for project dev servers with separate preview authentication.'
            )}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void loadState()}
            disabled={loading}
            className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>

          {isServerRunning && config?.configured ? (
            <button
              type="button"
              onClick={() => void mintPreviewTicket(selectedProject, 'iframe')}
              disabled={ticketLoading}
              className="min-h-[48px] whitespace-nowrap bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:opacity-60"
            >
              {ticketLoading ? 'Refreshing...' : 'Reload preview'}
            </button>
          ) : selectedProject && !isServerRunning ? (
            <button
              type="button"
              onClick={() => void handleStartServer()}
              disabled={busyAction === 'start'}
              className="min-h-[48px] whitespace-nowrap bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:opacity-60"
            >
              {busyAction === 'start' ? 'Starting...' : 'Start dev server'}
            </button>
          ) : null}
        </div>
      </div>

      {error && (
        <div role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-5 py-4 text-sm text-[#991B1B]">
          {error}
        </div>
      )}

      {/* Controls Bar */}
      <div className="flex flex-col gap-3 border border-[#E5E7EB] bg-[#F7F7F8] p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="min-w-[220px]">
            <label htmlFor="preview-project-select" className="sr-only">
              Select project
            </label>
            <select
              id="preview-project-select"
              value={selectedProject}
              onChange={(event) => onSelectProject(event.target.value)}
              disabled={projects.length === 0}
              className="min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 text-sm text-[#1F2937] focus:border-[#D91E2A] focus:outline-none disabled:opacity-50"
            >
              {projects.length === 0 ? (
                <option value="">No projects</option>
              ) : (
                projects.map((proj) => {
                  const srv = servers.find((s) => s.project === proj.name);
                  const running = srv && (srv.status === 'running' || srv.status === 'starting');
                  return (
                    <option key={proj.name} value={proj.name}>
                      {proj.name}
                      {running ? ` (running :${srv.port})` : ''}
                    </option>
                  );
                })
              )}
            </select>
          </div>

          <div className="flex border border-[#D1D5DB] bg-white" role="group" aria-label="Preview viewport">
            <button
              type="button"
              onClick={() => setViewport('desktop')}
              aria-pressed={viewport === 'desktop'}
              className={`inline-flex min-h-[48px] flex-1 items-center justify-center gap-2 whitespace-nowrap px-4 text-sm font-medium transition-colors sm:flex-none ${
                viewport === 'desktop'
                  ? 'bg-[#1F2937] text-white'
                  : 'text-[#4B5563] hover:bg-[#F7F7F8] hover:text-[#1F2937]'
              }`}
            >
              <Monitor className="h-4 w-4" />
              Desktop
            </button>
            <button
              type="button"
              onClick={() => setViewport('phone')}
              aria-pressed={viewport === 'phone'}
              className={`inline-flex min-h-[48px] flex-1 items-center justify-center gap-2 whitespace-nowrap border-l border-[#D1D5DB] px-4 text-sm font-medium transition-colors sm:flex-none ${
                viewport === 'phone'
                  ? 'bg-[#1F2937] text-white'
                  : 'text-[#4B5563] hover:bg-[#F7F7F8] hover:text-[#1F2937]'
              }`}
            >
              <Smartphone className="h-4 w-4" />
              Phone
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedProject && (
            <button
              type="button"
              onClick={() => setLogsOpen((prev) => !prev)}
              className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8]"
            >
              {logsOpen ? 'Hide logs' : 'Logs'}
            </button>
          )}
          {canShowFrame && newTabUrl && (
            <a
              href={newTabUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => {
                // Mint a fresh single-use ticket for the next Open tab click without reloading the iframe.
                setTimeout(() => {
                  if (selectedProject) void mintPreviewTicket(selectedProject, 'tab');
                }, 800);
              }}
              className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8]"
            >
              <ExternalLink className="h-4 w-4" />
              Open tab
            </a>
          )}
          {isServerRunning && (
            <button
              type="button"
              disabled={busyAction === 'stop'}
              onClick={() => void handleStopServer()}
              className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-white px-4 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5 disabled:opacity-50"
            >
              {busyAction === 'stop' ? 'Stopping...' : 'Stop server'}
            </button>
          )}
          {config && config.activePreviewSessionCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setRevokeError(null);
                setRevokeOpen(true);
              }}
              className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-white px-4 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5"
            >
              Lock preview
            </button>
          )}
        </div>
      </div>

      {/* Main Preview Area */}
      {loading ? (
        <div className="h-[480px] animate-pulse border border-[#E5E7EB] bg-[#F7F7F8]" />
      ) : config && !config.configured ? (
        <div className="border border-[#E5E7EB] bg-white p-6 sm:p-8">
          <h2 className="text-lg font-semibold text-[#1F2937]">Preview domain not configured</h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-[#4B5563]">
            {config.reason ||
              'Set PREVIEW_DOMAIN in .env and point its DNS record to this VPS before opening live project previews.'}
          </p>
          <p className="mt-3 max-w-2xl text-xs leading-5 text-[#6B7280]">
            Redline refuses to serve project code on the same host as the Redline UI so untrusted scripts cannot read your Redline session cookie or call the Redline API.
          </p>
        </div>
      ) : projects.length === 0 ? (
        <div className="border border-[#E5E7EB] bg-[#F7F7F8] px-6 py-12 text-center">
          <h2 className="text-lg font-semibold text-[#1F2937]">No projects to preview</h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-[#4B5563]">
            Create a project folder in <span className="font-mono text-[#1F2937]">/workspace</span> first, build an app, then start its dev server.
          </p>
          <button
            type="button"
            onClick={onOpenNewProject}
            className="mt-6 min-h-[48px] bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721]"
          >
            New project
          </button>
        </div>
      ) : !isServerRunning ? (
        <div className="border border-[#E5E7EB] bg-[#F7F7F8] px-6 py-12 text-center">
          <h2 className="text-lg font-semibold text-[#1F2937]">
            Dev server is not running for <span className="font-mono">{selectedProject}</span>
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-[#4B5563]">
            Start the project dev server to bind it to <span className="font-mono text-[#1F2937]">0.0.0.0</span> inside the sandbox and route it through{' '}
            <span className="font-mono text-[#1F2937]">{config?.previewHost || 'preview.MYDOMAIN'}</span>.
          </p>
          {activeServer?.error && (
            <p className="mx-auto mt-3 max-w-lg border border-[#D91E2A]/30 bg-white px-4 py-3 text-sm text-[#991B1B]">
              Last error: {activeServer.error}
            </p>
          )}
        </div>
      ) : ticketError ? (
        <div role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 p-6">
          <p className="text-sm font-medium text-[#D91E2A]">Preview authentication failed</p>
          <p className="mt-2 text-sm text-[#991B1B]">{ticketError}</p>
        </div>
      ) : ticketLoading || !iframeUrl ? (
        <div className="flex h-[480px] items-center justify-center border border-[#E5E7EB] bg-[#F7F7F8] text-sm text-[#4B5563]">
          Authenticating preview session...
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#6B7280]">
            <span>
              Serving <span className="font-mono text-[#1F2937]">{selectedProject}</span> via{' '}
              <span className="font-mono text-[#1F2937]">{config?.previewOrigin}</span>
            </span>
            <span className="font-mono tabular-nums">
              {viewport === 'phone' ? '390px phone viewport' : 'Full desktop viewport'} · Sandbox :
              {activeServer?.port}
            </span>
          </div>

          <div
            className={`border border-[#E5E7EB] bg-[#F7F7F8] ${
              viewport === 'phone' ? 'flex justify-center p-4 sm:p-6' : ''
            }`}
          >
            <iframe
              key={iframeUrl}
              src={iframeUrl}
              title={`Preview of ${selectedProject}`}
              sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
              className={`bg-white ${
                viewport === 'phone'
                  ? 'h-[720px] w-[390px] max-w-full border border-[#D1D5DB]'
                  : 'h-[680px] w-full'
              }`}
            />
          </div>
        </div>
      )}

      {/* Optional inline logs drawer */}
      {logsOpen && selectedProject && (
        <section className="border border-[#E5E7EB]">
          <div className="border-b border-[#E5E7EB] bg-[#F7F7F8] px-5 py-3 text-xs font-medium text-[#4B5563]">
            Dev server logs: <span className="font-mono text-[#1F2937]">{selectedProject}</span>
          </div>
          <div className="max-h-[280px] overflow-auto bg-[#111827] p-4 font-mono text-xs leading-6 text-[#F3F4F6]">
            {logs.length === 0 ? (
              <p className="text-[#9CA3AF]">No log output yet.</p>
            ) : (
              logs.map((entry) => (
                <div
                  key={entry.seq}
                  className={
                    entry.stream === 'stderr'
                      ? 'text-[#FCA5A5]'
                      : entry.stream === 'system'
                        ? 'text-[#9CA3AF]'
                        : 'text-[#F3F4F6]'
                  }
                >
                  <span className="whitespace-pre-wrap break-words">{entry.text}</span>
                </div>
              ))
            )}
          </div>
        </section>
      )}

      <ConfirmDialog
        open={revokeOpen}
        title="Lock all preview sessions?"
        description="This revokes every active preview session cookie on preview.MYDOMAIN. Open the Preview tab again from Redline whenever you want to re-authenticate."
        confirmLabel="Lock preview"
        busy={busyAction === 'revoke'}
        error={revokeError}
        onCancel={() => {
          if (busyAction !== 'revoke') {
            setRevokeOpen(false);
            setRevokeError(null);
          }
        }}
        onConfirm={handleRevokePreviewSessions}
      />
    </div>
  );
}
