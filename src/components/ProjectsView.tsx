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
    <div className="space-y-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="eyebrow">Workspace folders</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-[-0.03em] text-[#1B1E24] sm:text-[32px]">
            Projects
          </h1>
          <p className="mt-1.5 text-sm leading-6 text-[#525866]">
            Folders inside <span className="font-mono text-[#1B1E24]">{workspacePath || '/workspace'}</span>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              onRefresh();
              void loadServers();
            }}
            disabled={loading || serversLoading}
            className="btn btn-secondary"
          >
            <RefreshCw className={`h-4 w-4 ${loading || serversLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
          <button
            type="button"
            onClick={onOpenNewProject}
            disabled={Boolean(error)}
            className="btn btn-primary"
          >
            New project
          </button>
        </div>
      </header>

      {actionError && (
        <div role="alert" className="alert-error">
          {actionError}
        </div>
      )}

      {/* Running Dev Servers */}
      <section aria-labelledby="running-servers-heading" className="card space-y-4 p-5 sm:p-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 id="running-servers-heading" className="text-base font-semibold text-[#1B1E24]">
              Running dev servers
            </h2>
            <p className="mt-1 text-sm text-[#525866]">
              Internal-only servers let you preview an app without exposing it on the VPS IP.
            </p>
          </div>
          {allowedHosts.length > 0 && (
            <p className="text-xs text-[#5C6370]">
              Allowed hosts: <span className="font-mono text-[#525866]">{allowedHosts.join(', ')}</span>
            </p>
          )}
        </div>

        {serversError ? (
          <div role="alert" className="alert-error">
            {serversError}
          </div>
        ) : runningServers.length === 0 ? (
          <div className="card-subtle flex flex-col gap-2 p-5 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm leading-6 text-[#525866]">
              No dev servers running. Start a project below to bind it to{' '}
              <span className="font-mono text-[#1B1E24]">0.0.0.0</span> inside the sandbox only.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-[#E3E0D8]">
            <table className="w-full min-w-[680px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#E3E0D8] bg-[#F5F3EE] text-xs font-medium text-[#525866]">
                  <th className="px-4 py-3">Project</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Internal bind</th>
                  <th className="px-4 py-3">Framework</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E3E0D8]">
                {runningServers.map((srv) => {
                  const isBusy = busyProject === srv.project;
                  return (
                    <tr key={srv.project} className="bg-[#FCFBF8]">
                      <td className="px-4 py-3.5 font-mono text-sm font-medium text-[#1B1E24]">
                        {srv.project}
                      </td>
                      <td className="px-4 py-3.5">
                        <span className={`badge ${srv.status === 'error' ? 'badge-error' : 'badge-success'}`}>
                          {STATUS_LABELS[srv.status]}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-xs text-[#525866] tabular-nums">
                        0.0.0.0:{srv.port}
                      </td>
                      <td className="px-4 py-3.5 font-mono text-xs text-[#525866]">
                        {srv.detectedFramework}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => onOpenPreview(srv.project)}
                            className="btn btn-secondary min-h-[44px] px-3.5"
                          >
                            Preview
                          </button>
                          <button
                            type="button"
                            onClick={() => setLogProject(srv.project)}
                            className="btn btn-secondary min-h-[44px] px-3.5"
                          >
                            Logs
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleStopServer(srv.project)}
                            className="btn btn-danger min-h-[44px] px-3.5"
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
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="all-projects-heading" className="text-base font-semibold text-[#1B1E24]">
            Project folders
          </h2>
          <span className="badge tabular-nums">{projects.length} folders</span>
        </div>

        {loading && projects.length === 0 ? (
          <div className="space-y-3" aria-busy="true" aria-label="Loading projects">
            {[0, 1, 2].map((index) => (
              <div key={index} className="h-16 animate-pulse rounded-xl border border-[#E3E0D8] bg-[#F5F3EE]" />
            ))}
          </div>
        ) : error ? (
          <div role="alert" className="card p-6 sm:p-8">
            <span className="badge badge-error">Unable to load projects</span>
            <p className="mt-3 text-sm leading-6 text-[#525866]">{error.error}</p>
          </div>
        ) : projects.length === 0 ? (
          <div className="card flex flex-col items-center px-6 py-12 text-center">
            <h3 className="text-lg font-semibold tracking-[-0.02em] text-[#1B1E24]">No project folders found</h3>
            <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-[#525866]">
              Create a project folder in <span className="font-mono text-[#1B1E24]">/workspace</span> to keep code, chat sessions, and dev servers isolated.
            </p>
            <button type="button" onClick={onOpenNewProject} className="btn btn-primary mt-6">
              New project
            </button>
          </div>
        ) : (
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[860px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-[#E3E0D8] bg-[#F5F3EE] text-xs font-medium text-[#525866]">
                    <th className="px-5 py-3">Folder</th>
                    <th className="px-5 py-3">Items</th>
                    <th className="px-5 py-3">Dev server</th>
                    <th className="px-5 py-3">Modified</th>
                    <th className="px-5 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E3E0D8]">
                  {projects.map((project) => {
                    const srv = serverByProject.get(project.name);
                    const isRunning = srv && (srv.status === 'running' || srv.status === 'starting');
                    const isBusy = busyProject === project.name;
                    return (
                      <tr key={project.name} className="bg-[#FCFBF8] transition-colors hover:bg-[#FAF8F4]">
                        <td className="px-5 py-4">
                          <div className="font-mono text-sm font-medium text-[#1B1E24]">{project.name}</div>
                          <div className="mt-0.5 font-mono text-xs text-[#5C6370]">{project.path}</div>
                        </td>
                        <td className="px-5 py-4 text-[#525866] tabular-nums">{project.entryCount}</td>
                        <td className="px-5 py-4">
                          {srv ? (
                            <div>
                              <div
                                className={`text-sm font-medium ${
                                  srv.status === 'error' ? 'text-[#B91C1C]' : 'text-[#1B1E24]'
                                }`}
                              >
                                {STATUS_LABELS[srv.status]}
                              </div>
                              <div className="mt-0.5 font-mono text-xs text-[#5C6370] tabular-nums">
                                {isRunning ? `:${srv.port}` : srv.error ? 'Check logs' : `Last :${srv.port}`}
                              </div>
                            </div>
                          ) : (
                            <span className="text-sm text-[#5C6370]">Stopped</span>
                          )}
                        </td>
                        <td className="px-5 py-4 text-[#525866] tabular-nums">
                          {formatRelativeDate(project.modifiedAt)}
                        </td>
                        <td className="px-5 py-4">
                          <div className="flex flex-wrap justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => onOpenProject(project.name)}
                              className="btn btn-secondary min-h-[44px] px-3.5"
                            >
                              Open
                            </button>
                            {isRunning ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => onOpenPreview(project.name)}
                                  className="btn btn-secondary min-h-[44px] px-3.5"
                                >
                                  Preview
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleStopServer(project.name)}
                                  className="btn btn-danger min-h-[44px] px-3.5"
                                >
                                  {isBusy ? 'Stopping...' : 'Stop'}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleStartServer(project.name)}
                                className="btn btn-secondary min-h-[44px] px-3.5"
                              >
                                {isBusy ? 'Starting...' : 'Start'}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setLogProject(project.name)}
                              className="btn btn-secondary min-h-[44px] px-3.5"
                            >
                              Logs
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteError(null);
                                setDeleteTarget(project);
                              }}
                              className="btn btn-danger min-h-[44px] px-3.5"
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
          </div>
        )}
      </section>

      {/* Logs & Command Modal */}
      {logProject && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#17191E]/50 p-4 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby={logTitleId}
          onClick={() => setLogProject(null)}
        >
          <div
            className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[#E3E0D8] bg-[#FCFBF8] shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-[#E3E0D8] px-5 py-4 sm:px-6">
              <div className="min-w-0">
                <p className="eyebrow">Dev server</p>
                <h2 id={logTitleId} className="mt-0.5 truncate text-lg font-semibold tracking-[-0.02em] text-[#1B1E24]">
                  Logs for <span className="font-mono">{logProject}</span>
                </h2>
                <p className="mt-1 text-xs text-[#5C6370]">
                  Status:{' '}
                  <span className="font-medium text-[#1B1E24]">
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
                className="icon-button -mr-2 -mt-1"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form
              onSubmit={handleCustomStartSubmit}
              className="flex flex-col gap-3 border-b border-[#E3E0D8] bg-[#F5F3EE] px-5 py-4 sm:flex-row sm:items-end sm:px-6"
            >
              <div className="flex-1">
                <label htmlFor={cmdInputId} className="label text-xs">
                  Start command <span className="font-normal text-[#5C6370]">(optional override)</span>
                </label>
                <input
                  id={cmdInputId}
                  type="text"
                  value={customCommand}
                  onChange={(event) => setCustomCommand(event.target.value)}
                  placeholder={suggestedCommand || 'npm run dev -- --host 0.0.0.0'}
                  autoComplete="off"
                  spellCheck={false}
                  className="field mt-1.5 font-mono text-xs"
                />
              </div>
              <div className="flex shrink-0 gap-2">
                <button
                  type="submit"
                  disabled={busyProject === logProject}
                  className="btn btn-primary"
                >
                  {logServer && (logServer.status === 'running' || logServer.status === 'starting')
                    ? 'Restart server'
                    : 'Start server'}
                </button>
                {logServer && (logServer.status === 'running' || logServer.status === 'starting') && (
                  <button
                    type="button"
                    disabled={busyProject === logProject}
                    onClick={() => void handleStopServer(logProject)}
                    className="btn btn-danger"
                  >
                    Stop
                  </button>
                )}
              </div>
            </form>

            {logsError && (
              <div role="alert" className="border-b border-[#E3E0D8] bg-[#FEF2F2] px-6 py-3 text-sm text-[#B91C1C]">
                {logsError}
              </div>
            )}

            <div
              ref={logContainerRef}
              className="min-h-[260px] flex-1 overflow-auto bg-[#17191E] p-5 font-mono text-xs leading-6 text-[#E8E6E0]"
            >
              {logsLoading ? (
                <p className="text-[#A6AAB5]">Loading logs...</p>
              ) : logEntries.length === 0 ? (
                <p className="text-[#A6AAB5]">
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
                          ? 'text-[#A6AAB5]'
                          : 'text-[#E8E6E0]'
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
