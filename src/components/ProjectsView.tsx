import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { apiRequest, formatRelativeDate } from '../lib/api';
import type {
  ApiError,
  DevServerLogEntry,
  DevServerLogsResponse,
  DevServersResponse,
  DevServerSummary,
  ProjectEntry,
} from '../shared/types';
import { ConfirmDialog } from './ConfirmDialog';

interface ProjectsViewProps {
  projects: ProjectEntry[];
  workspacePath: string | null;
  loading: boolean;
  error: ApiError | null;
  onRefresh: () => void;
  onOpenNewProject: () => void;
  onOpenProject: (name: string) => void;
  onOpenPreview: (name: string) => void;
  onProjectDeleted: (name: string) => void;
  onUnauthorized: () => void;
}

const STATUS_LABELS: Record<DevServerSummary['status'], string> = {
  starting: 'Starting',
  running: 'Running',
  stopped: 'Stopped',
  error: 'Error',
};

export function ProjectsView({
  projects,
  workspacePath,
  loading,
  error,
  onRefresh,
  onOpenNewProject,
  onOpenProject,
  onOpenPreview,
  onProjectDeleted,
  onUnauthorized,
}: ProjectsViewProps) {
  const [servers, setServers] = useState<DevServerSummary[]>([]);
  const [allowedHosts, setAllowedHosts] = useState<string[]>([]);
  const [serversLoading, setServersLoading] = useState(false);
  const [serversError, setServersError] = useState<string | null>(null);
  const [busyProject, setBusyProject] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<ProjectEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [logProject, setLogProject] = useState<string | null>(null);
  const [logServer, setLogServer] = useState<DevServerSummary | null>(null);
  const [logEntries, setLogEntries] = useState<DevServerLogEntry[]>([]);
  const [logFramework, setLogFramework] = useState<string>('unknown');
  const [suggestedCommand, setSuggestedCommand] = useState<string | null>(null);
  const [customCommand, setCustomCommand] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const logContainerRef = useRef<HTMLDivElement | null>(null);
  const lastLogSeqRef = useRef(0);
  const logTitleId = useId();
  const cmdInputId = useId();

  const loadServers = useCallback(async () => {
    setServersLoading(true);
    setServersError(null);
    try {
      const data = await apiRequest<DevServersResponse>('/api/dev-servers');
      setServers(data.servers || []);
      setAllowedHosts(data.allowedHosts || []);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setServersError(apiErr.error || 'Could not load dev server status.');
    } finally {
      setServersLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void loadServers();
    const timer = setInterval(() => {
      void loadServers();
    }, 5000);
    return () => clearInterval(timer);
  }, [loadServers]);

  const fetchLogs = useCallback(
    async (project: string, reset = false) => {
      if (reset) {
        lastLogSeqRef.current = 0;
        setLogsLoading(true);
        setLogsError(null);
      }
      try {
        const since = reset ? 0 : lastLogSeqRef.current;
        const data = await apiRequest<DevServerLogsResponse>(
          `/api/dev-servers/${encodeURIComponent(project)}/logs?since=${since}`
        );
        setLogServer(data.server);
        setLogFramework(data.detectedFramework);
        setSuggestedCommand(data.suggestedCommand);
        if (reset) {
          setLogEntries(data.logs);
          setCustomCommand(data.server?.command || data.suggestedCommand || '');
        } else if (data.logs.length > 0) {
          setLogEntries((prev) => [...prev, ...data.logs].slice(-500));
        }
        const newest = data.logs[data.logs.length - 1];
        if (newest) {
          lastLogSeqRef.current = newest.seq;
        }
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setLogsError(apiErr.error || 'Could not load dev server logs.');
      } finally {
        if (reset) {
          setLogsLoading(false);
        }
      }
    },
    [onUnauthorized]
  );

  useEffect(() => {
    if (!logProject) return;
    void fetchLogs(logProject, true);
    const timer = setInterval(() => {
      void fetchLogs(logProject, false);
    }, 2000);
    return () => clearInterval(timer);
  }, [logProject, fetchLogs]);

  useEffect(() => {
    if (!logContainerRef.current) return;
    logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
  }, [logEntries.length]);

  useEffect(() => {
    if (!logProject) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLogProject(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [logProject]);

  async function handleStartServer(project: string, command?: string) {
    setBusyProject(project);
    setActionError(null);
    setLogsError(null);
    try {
      await apiRequest<{ server: DevServerSummary }>(
        `/api/dev-servers/${encodeURIComponent(project)}/start`,
        {
          method: 'POST',
          body: command && command.trim() ? { command: command.trim() } : {},
        }
      );
      await loadServers();
      if (logProject === project) {
        await fetchLogs(project, true);
      }
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      const message = apiErr.error || 'Could not start dev server.';
      setActionError(message);
      if (logProject === project) {
        setLogsError(message);
      }
    } finally {
      setBusyProject(null);
    }
  }

  async function handleStopServer(project: string) {
    setBusyProject(project);
    setActionError(null);
    try {
      await apiRequest<{ ok: boolean; server: DevServerSummary | null }>(
        `/api/dev-servers/${encodeURIComponent(project)}/stop`,
        { method: 'POST' }
      );
      await loadServers();
      if (logProject === project) {
        await fetchLogs(project, false);
      }
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Could not stop dev server.');
    } finally {
      setBusyProject(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await apiRequest<{ ok: boolean }>(`/api/projects/${encodeURIComponent(deleteTarget.name)}`, {
        method: 'DELETE',
        body: { confirmName: deleteTarget.name },
      });
      const removedName = deleteTarget.name;
      setDeleteTarget(null);
      if (logProject === removedName) {
        setLogProject(null);
      }
      await loadServers();
      onProjectDeleted(removedName);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        setDeleteTarget(null);
        onUnauthorized();
        return;
      }
      setDeleteError(apiErr.error || 'Could not delete project folder.');
    } finally {
      setDeleting(false);
    }
  }

  async function handleCustomStartSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!logProject) return;
    await handleStartServer(logProject, customCommand);
  }

  const serverByProject = new Map(servers.map((srv) => [srv.project, srv]));
  const runningServers = servers.filter(
    (srv) => srv.status === 'running' || srv.status === 'starting'
  );

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-5 border-b border-[#E5E7EB] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#1F2937] sm:text-3xl">
            Projects
          </h1>
          <p className="mt-1 text-sm text-[#4B5563]">
            Folders inside{' '}
            <span className="font-mono text-[#1F2937]">{workspacePath || '/workspace'}</span>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => {
              onRefresh();
              void loadServers();
            }}
            disabled={loading || serversLoading}
            className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#D1D5DB] bg-white px-5 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading || serversLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={onOpenNewProject}
            disabled={Boolean(error)}
            className="min-h-[48px] whitespace-nowrap bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:cursor-not-allowed disabled:opacity-45"
          >
            New project
          </button>
        </div>
      </div>

      {actionError && (
        <div role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-5 py-4 text-sm text-[#991B1B]">
          {actionError}
        </div>
      )}

      {/* Running Dev Servers */}
      <section aria-labelledby="running-servers-heading" className="space-y-4">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
          <h2 id="running-servers-heading" className="text-lg font-semibold text-[#1F2937]">
            Running dev servers
          </h2>
          {allowedHosts.length > 0 && (
            <p className="text-xs text-[#6B7280]">
              Allowed hosts: <span className="font-mono text-[#4B5563]">{allowedHosts.join(', ')}</span>
            </p>
          )}
        </div>

        {serversError ? (
          <div role="alert" className="border border-[#D91E2A]/30 bg-white px-5 py-4 text-sm text-[#4B5563]">
            {serversError}
          </div>
        ) : runningServers.length === 0 ? (
          <div className="border border-[#E5E7EB] bg-[#F7F7F8] px-5 py-5 text-sm text-[#4B5563]">
            No dev servers running. Start a project below to bind it to{' '}
            <span className="font-mono text-[#1F2937]">0.0.0.0</span> inside the sandbox only (never exposed on the VPS IP).
          </div>
        ) : (
          <div className="overflow-x-auto border border-[#E5E7EB]">
            <table className="w-full min-w-[640px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#E5E7EB] bg-[#F7F7F8] text-xs font-medium text-[#4B5563]">
                  <th className="px-5 py-3">Project</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3">Internal bind</th>
                  <th className="px-5 py-3">Framework</th>
                  <th className="px-5 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB]">
                {runningServers.map((srv) => {
                  const isBusy = busyProject === srv.project;
                  return (
                    <tr key={srv.project} className="bg-white">
                      <td className="px-5 py-4 font-mono text-sm font-medium text-[#1F2937]">
                        {srv.project}
                      </td>
                      <td className="px-5 py-4 text-[#1F2937]">{STATUS_LABELS[srv.status]}</td>
                      <td className="px-5 py-4 font-mono text-xs text-[#4B5563] tabular-nums">
                        0.0.0.0:{srv.port}
                      </td>
                      <td className="px-5 py-4 font-mono text-xs text-[#4B5563]">
                        {srv.detectedFramework}
                      </td>
                      <td className="px-5 py-4">
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => onOpenPreview(srv.project)}
                            className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8]"
                          >
                            Preview
                          </button>
                          <button
                            type="button"
                            onClick={() => setLogProject(srv.project)}
                            className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8]"
                          >
                            Logs
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleStopServer(srv.project)}
                            className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-white px-4 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5 disabled:opacity-50"
                          >
                            {isBusy ? 'Stopping...' : 'Stop'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* All Projects */}
      <section aria-labelledby="all-projects-heading" className="space-y-4">
        <h2 id="all-projects-heading" className="text-lg font-semibold text-[#1F2937]">
          Project folders
        </h2>

        {loading && projects.length === 0 ? (
          <div className="space-y-3" aria-busy="true" aria-label="Loading projects">
            {[0, 1, 2].map((index) => (
              <div key={index} className="h-16 animate-pulse border border-[#E5E7EB] bg-[#F7F7F8]" />
            ))}
          </div>
        ) : error ? (
          <div role="alert" className="border border-[#D91E2A]/30 bg-white p-6 sm:p-8">
            <p className="text-sm font-medium text-[#D91E2A]">Unable to load projects</p>
            <p className="mt-2 text-sm leading-6 text-[#4B5563]">{error.error}</p>
          </div>
        ) : projects.length === 0 ? (
          <div className="border border-[#E5E7EB] bg-[#F7F7F8] px-6 py-12 text-center">
            <h3 className="text-lg font-semibold text-[#1F2937]">No project folders found</h3>
            <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-[#4B5563]">
              Create a project folder in <span className="font-mono text-[#1F2937]">/workspace</span> to keep code, chat sessions, and dev servers isolated.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto border border-[#E5E7EB]">
            <table className="w-full min-w-[780px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#E5E7EB] bg-[#F7F7F8] text-xs font-medium text-[#4B5563]">
                  <th className="px-5 py-3">Folder</th>
                  <th className="px-5 py-3">Items</th>
                  <th className="px-5 py-3">Dev server</th>
                  <th className="px-5 py-3">Modified</th>
                  <th className="px-5 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB]">
                {projects.map((project) => {
                  const srv = serverByProject.get(project.name);
                  const isRunning = srv && (srv.status === 'running' || srv.status === 'starting');
                  const isBusy = busyProject === project.name;
                  return (
                    <tr key={project.name} className="bg-white">
                      <td className="px-5 py-4">
                        <div className="font-mono text-sm font-medium text-[#1F2937]">
                          {project.name}
                        </div>
                        <div className="mt-0.5 font-mono text-xs text-[#6B7280]">{project.path}</div>
                      </td>
                      <td className="px-5 py-4 text-[#4B5563] tabular-nums">{project.entryCount}</td>
                      <td className="px-5 py-4">
                        {srv ? (
                          <div>
                            <div
                              className={`text-sm font-medium ${
                                srv.status === 'error' ? 'text-[#D91E2A]' : 'text-[#1F2937]'
                              }`}
                            >
                              {STATUS_LABELS[srv.status]}
                            </div>
                            <div className="mt-0.5 font-mono text-xs text-[#6B7280] tabular-nums">
                              {isRunning ? `:${srv.port}` : srv.error ? 'Check logs' : `Last :${srv.port}`}
                            </div>
                          </div>
                        ) : (
                          <span className="text-sm text-[#6B7280]">Stopped</span>
                        )}
                      </td>
                      <td className="px-5 py-4 text-[#4B5563] tabular-nums">
                        {formatRelativeDate(project.modifiedAt)}
                      </td>
                      <td className="px-5 py-4">
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => onOpenProject(project.name)}
                            className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8]"
                          >
                            Open
                          </button>
                          {isRunning ? (
                            <>
                              <button
                                type="button"
                                onClick={() => onOpenPreview(project.name)}
                                className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8]"
                              >
                                Preview
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleStopServer(project.name)}
                                className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-white px-4 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5 disabled:opacity-50"
                              >
                                {isBusy ? 'Stopping...' : 'Stop'}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleStartServer(project.name)}
                              className="min-h-[48px] whitespace-nowrap border border-[#1F2937] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8] disabled:opacity-50"
                            >
                              {isBusy ? 'Starting...' : 'Start'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setLogProject(project.name)}
                            className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8]"
                          >
                            Logs
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(project);
                            }}
                            className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-white px-4 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5"
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Logs & Command Modal */}
      {logProject && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2937]/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby={logTitleId}
          onClick={() => setLogProject(null)}
        >
          <div
            className="flex max-h-[88vh] w-full max-w-3xl flex-col border border-[#E5E7EB] bg-white"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-[#E5E7EB] px-6 py-4">
              <div>
                <h2 id={logTitleId} className="text-lg font-semibold text-[#1F2937]">
                  Dev server logs: <span className="font-mono">{logProject}</span>
                </h2>
                <p className="mt-1 text-xs text-[#6B7280]">
                  Status:{' '}
                  <span className="font-medium text-[#1F2937]">
                    {logServer ? STATUS_LABELS[logServer.status] : 'Stopped'}
                  </span>
                  {logServer ? ` · 0.0.0.0:${logServer.port}` : ''}
                  {logFramework !== 'unknown' ? ` · ${logFramework}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLogProject(null)}
                aria-label="Close logs dialog"
                className="-mr-2 -mt-1 flex min-h-[48px] min-w-[48px] items-center justify-center text-[#4B5563] hover:text-[#1F2937]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form
              onSubmit={handleCustomStartSubmit}
              className="flex flex-col gap-3 border-b border-[#E5E7EB] bg-[#F7F7F8] px-6 py-4 sm:flex-row sm:items-end"
            >
              <div className="flex-1">
                <label htmlFor={cmdInputId} className="block text-xs font-medium text-[#4B5563]">
                  Start command (optional override)
                </label>
                <input
                  id={cmdInputId}
                  type="text"
                  value={customCommand}
                  onChange={(event) => setCustomCommand(event.target.value)}
                  placeholder={suggestedCommand || 'npm run dev -- --host 0.0.0.0'}
                  autoComplete="off"
                  spellCheck={false}
                  className="mt-1.5 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-3 font-mono text-xs text-[#1F2937] placeholder:text-[#6B7280] focus:border-[#D91E2A] focus:outline-none"
                />
              </div>
              <div className="flex shrink-0 gap-2">
                <button
                  type="submit"
                  disabled={busyProject === logProject}
                  className="min-h-[48px] whitespace-nowrap bg-[#1F2937] px-4 text-sm font-medium text-white transition-colors hover:bg-[#111827] disabled:opacity-50"
                >
                  {logServer && (logServer.status === 'running' || logServer.status === 'starting')
                    ? 'Restart'
                    : 'Start'}
                </button>
                {logServer && (logServer.status === 'running' || logServer.status === 'starting') && (
                  <button
                    type="button"
                    disabled={busyProject === logProject}
                    onClick={() => void handleStopServer(logProject)}
                    className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-white px-4 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5 disabled:opacity-50"
                  >
                    Stop
                  </button>
                )}
              </div>
            </form>

            {logsError && (
              <div role="alert" className="border-b border-[#D91E2A]/30 bg-[#D91E2A]/5 px-6 py-3 text-sm text-[#991B1B]">
                {logsError}
              </div>
            )}

            <div
              ref={logContainerRef}
              className="min-h-[260px] flex-1 overflow-auto bg-[#111827] p-5 font-mono text-xs leading-6 text-[#F3F4F6]"
            >
              {logsLoading ? (
                <p className="text-[#9CA3AF]">Loading logs...</p>
              ) : logEntries.length === 0 ? (
                <p className="text-[#9CA3AF]">
                  No log output yet. Start the dev server to stream stdout and stderr here.
                </p>
              ) : (
                logEntries.map((entry) => (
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
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={`Delete ${deleteTarget?.name || 'project'}?`}
        description="This stops any running dev server for this project and permanently removes the folder, every file inside it from /workspace, and its saved chat history. This action cannot be undone."
        confirmLabel="Delete folder"
        requireTextMatch={deleteTarget?.name}
        requireTextLabel={
          deleteTarget ? `Type ${deleteTarget.name} to confirm deletion` : undefined
        }
        busy={deleting}
        error={deleteError}
        onCancel={() => {
          if (!deleting) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
