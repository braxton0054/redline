import { useCallback, useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Activity,
  Blocks,
  Ellipsis,
  FolderKanban,
  GitBranch,
  MessageSquare,
  MonitorPlay,
  Settings,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { AuthView } from './components/AuthView';
import { ChatView } from './components/ChatView';
import { ExtensionsView } from './components/ExtensionsView';
import { GitView } from './components/GitView';
import { PreviewView } from './components/PreviewView';
import { ProjectsView } from './components/ProjectsView';
import { RedlineMark } from './components/RedlineMark';
import { SettingsView } from './components/SettingsView';
import { SystemView } from './components/SystemView';
import { apiRequest } from './lib/api';
import type {
  AgentKind,
  AgyStatus,
  ApiError,
  AuthStatus,
  NavSection,
  OpenApiDocSummary,
  ProjectEntry,
  ProjectsResponse,
  SandboxHealth,
  SettingsResponse,
} from './shared/types';

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: LucideIcon; primary?: boolean }> = [
  { id: 'chat', label: 'Chat', icon: MessageSquare, primary: true },
  { id: 'projects', label: 'Projects', icon: FolderKanban, primary: true },
  { id: 'preview', label: 'Preview', icon: MonitorPlay },
  { id: 'git', label: 'Git', icon: GitBranch, primary: true },
  { id: 'extensions', label: 'Skills', icon: Blocks },
  { id: 'settings', label: 'Settings', icon: Settings, primary: true },
  { id: 'system', label: 'Sandbox', icon: Activity },
];

const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export default function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeNav, setActiveNav] = useState<NavSection>('chat');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [health, setHealth] = useState<SandboxHealth | null>(null);
  const [openApiDoc, setOpenApiDoc] = useState<OpenApiDocSummary | null>(null);
  const [agyStatus, setAgyStatus] = useState<AgyStatus | null>(null);
  const [defaultAgent, setDefaultAgent] = useState<AgentKind>('opencode');
  const [projects, setProjects] = useState<ProjectEntry[]>([]);
  const [selectedProject, setSelectedProject] = useState('');
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [sandboxLoading, setSandboxLoading] = useState(false);
  const [sandboxError, setSandboxError] = useState<ApiError | null>(null);
  const [projectsError, setProjectsError] = useState<ApiError | null>(null);

  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [createProjectError, setCreateProjectError] = useState<string | null>(null);
  const createTitleId = useId();
  const createInputId = useId();

  const loadAuthStatus = useCallback(async () => {
    setAuthError(null);
    try {
      const status = await apiRequest<AuthStatus>('/api/auth/status');
      setAuthStatus(status);
      return status;
    } catch (err) {
      const apiErr = err as ApiError;
      setAuthError(apiErr.error || 'Could not reach Redline backend.');
      return null;
    } finally {
      setAuthLoading(false);
    }
  }, []);

  const refreshSandboxData = useCallback(async () => {
    setSandboxLoading(true);
    setSandboxError(null);
    setProjectsError(null);

    try {
      const [healthRes, projectsRes, docRes, agyRes, settingsRes] = await Promise.allSettled([
        apiRequest<SandboxHealth>('/api/sandbox/health'),
        apiRequest<ProjectsResponse>('/api/projects'),
        apiRequest<OpenApiDocSummary>('/api/opencode/doc'),
        apiRequest<AgyStatus>('/api/agy/status'),
        apiRequest<SettingsResponse>('/api/settings'),
      ]);

      let unauthorized = false;

      if (healthRes.status === 'fulfilled') {
        setHealth(healthRes.value);
      } else {
        const err = healthRes.reason as ApiError;
        if (err.status === 401) {
          unauthorized = true;
        } else {
          setHealth(null);
          setSandboxError(err);
        }
      }

      if (projectsRes.status === 'fulfilled') {
        const list = projectsRes.value.projects;
        setProjects(list);
        setWorkspacePath(projectsRes.value.workspacePath);
        setSelectedProject((prev) => {
          if (prev && list.some((p) => p.name === prev)) return prev;
          return list[0]?.name || '';
        });
      } else {
        const err = projectsRes.reason as ApiError;
        if (err.status === 401) {
          unauthorized = true;
        } else {
          setProjects([]);
          setProjectsError(err);
        }
      }

      if (docRes.status === 'fulfilled') {
        setOpenApiDoc(docRes.value);
      } else {
        const err = docRes.reason as ApiError;
        if (err.status === 401) {
          unauthorized = true;
        } else {
          setOpenApiDoc(null);
        }
      }

      if (agyRes.status === 'fulfilled') {
        setAgyStatus(agyRes.value);
      } else {
        const err = agyRes.reason as ApiError;
        if (err.status === 401) {
          unauthorized = true;
        } else {
          setAgyStatus(null);
        }
      }

      if (settingsRes.status === 'fulfilled') {
        setDefaultAgent(settingsRes.value.defaultAgent || 'opencode');
      }

      if (unauthorized) {
        await loadAuthStatus();
      }
    } finally {
      setSandboxLoading(false);
    }
  }, [loadAuthStatus]);

  useEffect(() => {
    void loadAuthStatus();
  }, [loadAuthStatus]);

  useEffect(() => {
    if (authStatus?.authenticated) {
      void refreshSandboxData();
    }
  }, [authStatus?.authenticated, refreshSandboxData]);

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [activeNav]);

  useEffect(() => {
    if (!newProjectOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !creatingProject) {
        setNewProjectOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [newProjectOpen, creatingProject]);

  function handleAuthenticated(expiresAt: string, passwordSource: 'env' | 'local') {
    setAuthStatus((prev) => ({
      initialized: true,
      authenticated: true,
      passwordSource,
      sandboxConfigured: prev?.sandboxConfigured ?? false,
      activeSessionCount: prev?.activeSessionCount ?? 1,
      passwordUpdatedAt: prev?.passwordUpdatedAt ?? null,
      sessionExpiresAt: expiresAt,
    }));
    void loadAuthStatus();
  }

  async function handleSignOut() {
    try {
      await apiRequest<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local state regardless.
    }
    setHealth(null);
    setOpenApiDoc(null);
    setAgyStatus(null);
    setProjects([]);
    setSelectedProject('');
    setSandboxError(null);
    setProjectsError(null);
    setActiveNav('chat');
    setMobileMenuOpen(false);
    await loadAuthStatus();
  }

  async function handleRevokeAll() {
    await apiRequest<{ ok: boolean }>('/api/auth/revoke-all', { method: 'POST' });
    setHealth(null);
    setOpenApiDoc(null);
    setAgyStatus(null);
    setProjects([]);
    setSelectedProject('');
    setSandboxError(null);
    setProjectsError(null);
    setActiveNav('chat');
    setMobileMenuOpen(false);
    await loadAuthStatus();
  }

  function handleOpenNewProject() {
    setNewProjectName('');
    setCreateProjectError(null);
    setNewProjectOpen(true);
  }

  async function handleCreateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = newProjectName.trim();
    if (!PROJECT_NAME_PATTERN.test(trimmed) || trimmed.includes('..')) {
      setCreateProjectError(
        'Start with a lowercase letter or number. Use only lowercase letters, numbers, dots, underscores, or hyphens (max 63 chars).'
      );
      return;
    }

    setCreatingProject(true);
    setCreateProjectError(null);
    try {
      await apiRequest<{ project: ProjectEntry }>('/api/projects', {
        method: 'POST',
        body: { name: trimmed },
      });
      setNewProjectOpen(false);
      setNewProjectName('');
      setSelectedProject(trimmed);
      setActiveNav('chat');
      await refreshSandboxData();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        setNewProjectOpen(false);
        await loadAuthStatus();
        return;
      }
      setCreateProjectError(apiErr.error || 'Could not create project folder.');
    } finally {
      setCreatingProject(false);
    }
  }

  function handleNavigate(section: NavSection) {
    setActiveNav(section);
    setMobileMenuOpen(false);
  }

  const sandboxOnline = Boolean(health) && !sandboxError;
  const agyConnected = Boolean(agyStatus?.signedIn);
  const primaryMobileNav = NAV_ITEMS.filter((item) => item.primary);
  const moreMobileNav = NAV_ITEMS.filter((item) => !item.primary);

  if (authLoading) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#F4F3EF] px-6">
        <RedlineMark />
        <p className="mt-5 flex items-center gap-2 text-sm text-[#525866]" role="status">
          <span className="h-2 w-2 animate-pulse rounded-full bg-[#D91E2A]" aria-hidden="true" />
          Loading your workspace...
        </p>
      </div>
    );
  }

  if (authError && !authStatus) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#F4F3EF] px-6">
        <div className="card w-full max-w-md p-8">
          <RedlineMark />
          <h1 className="mt-8 text-xl font-semibold tracking-[-0.02em] text-[#1B1E24]">Server unavailable</h1>
          <p className="mt-2 text-sm leading-6 text-[#525866]">{authError}</p>
          <button
            type="button"
            onClick={() => {
              setAuthLoading(true);
              void loadAuthStatus();
            }}
            className="btn btn-primary mt-6 w-full"
          >
            Retry connection
          </button>
        </div>
      </div>
    );
  }

  if (!authStatus || !authStatus.authenticated) {
    return (
      <AuthView
        mode={authStatus?.initialized ? 'login' : 'setup'}
        passwordSource={authStatus?.passwordSource || 'none'}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  const activeLabel = NAV_ITEMS.find((item) => item.id === activeNav)?.label || 'Chat';

  return (
    <div className="flex min-h-screen bg-[#F4F3EF] text-[#1B1E24]">
      {/* Desktop Sidebar */}
      <aside className="hidden w-[248px] shrink-0 flex-col bg-[#17191E] text-[#F4F1EA] lg:sticky lg:top-0 lg:flex lg:h-screen">
        <div className="px-6 pb-5 pt-7">
          <RedlineMark tone="light" />
        </div>
        <div className="mx-6 h-px bg-[#FCFBF8]/10" />

        <nav aria-label="Primary navigation" className="flex-1 px-3 py-6">
          <p className="eyebrow px-3 pb-2 text-[#9CA0AA]">Workspace</p>
          <ul className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const active = activeNav === item.id;
              const Icon = item.icon;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => handleNavigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`relative flex min-h-[44px] w-full items-center gap-3 rounded-lg px-3 text-left text-sm font-medium transition-colors ${
                      active
                        ? 'bg-[#FCFBF8]/10 text-white'
                        : 'text-[#B6BAC4] hover:bg-[#FCFBF8]/5 hover:text-white'
                    }`}
                  >
                    {active && (
                      <span
                        aria-hidden="true"
                        className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-[#D91E2A]"
                      />
                    )}
                    <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-[#FF8A92]' : 'text-[#8F95A1]'}`} aria-hidden="true" />
                    {item.label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="border-t border-white/10 p-4">
          <p className="eyebrow px-2 pb-2 text-[#9CA0AA]">Runtime</p>
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => handleNavigate('system')}
              className="flex min-h-[44px] w-full items-center gap-3 rounded-lg px-2 text-left transition-colors hover:bg-[#FCFBF8]/5"
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${sandboxOnline ? 'bg-[#4ADE80]' : 'bg-[#F87171]'}`}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium text-[#F4F1EA]">Sandbox</span>
                <span className="block truncate text-[11px] text-[#9CA0AA]">
                  {sandboxOnline ? 'Connected' : 'Unavailable'}
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => handleNavigate('settings')}
              className="flex min-h-[44px] w-full items-center gap-3 rounded-lg px-2 text-left transition-colors hover:bg-[#FCFBF8]/5"
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${agyConnected ? 'bg-[#4ADE80]' : 'bg-[#FBBF24]'}`}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium text-[#F4F1EA]">Antigravity</span>
                <span className="block truncate text-[11px] text-[#9CA0AA]">
                  {agyConnected ? 'Google connected' : 'Google sign-in needed'}
                </span>
              </span>
            </button>
          </div>
          <p className="mt-3 px-2 text-[11px] text-[#9CA0AA]">Single-user instance</p>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile Header */}
        <header className="sticky top-0 z-30 flex min-h-[60px] items-center justify-between bg-[#17191E] px-4 text-white lg:hidden">
          <RedlineMark compact tone="light" />
          <button
            type="button"
            onClick={() => handleNavigate('system')}
            className="flex min-h-[44px] items-center gap-2 rounded-lg px-2 text-xs font-medium text-[#DDE0E5] hover:bg-[#FCFBF8]/10"
            aria-label={`Sandbox ${sandboxOnline ? 'connected' : 'unavailable'}. Open sandbox status.`}
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-full ${sandboxOnline ? 'bg-[#4ADE80]' : 'bg-[#F87171]'}`}
            />
            {sandboxOnline ? 'Sandbox online' : 'Sandbox offline'}
          </button>
        </header>

        {/* Main Content */}
        <main className="flex-1 px-4 pb-28 pt-5 sm:px-7 sm:pt-7 lg:px-10 lg:pb-10 lg:pt-8">
          <div className="mx-auto w-full max-w-[1200px]">
            {activeNav === 'chat' && (
              <ChatView
                projects={projects}
                selectedProject={selectedProject}
                defaultAgent={defaultAgent}
                agyStatus={agyStatus}
                sandboxError={sandboxError}
                onSelectProject={setSelectedProject}
                onOpenNewProject={handleOpenNewProject}
                onNavigate={handleNavigate}
                onUnauthorized={() => void loadAuthStatus()}
              />
            )}

            {activeNav === 'projects' && (
              <ProjectsView
                projects={projects}
                workspacePath={workspacePath}
                loading={sandboxLoading}
                error={projectsError}
                onRefresh={() => void refreshSandboxData()}
                onOpenNewProject={handleOpenNewProject}
                onOpenProject={(name) => {
                  setSelectedProject(name);
                  setActiveNav('chat');
                }}
                onOpenPreview={(name) => {
                  setSelectedProject(name);
                  setActiveNav('preview');
                }}
                onProjectDeleted={(name) => {
                  if (selectedProject === name) {
                    setSelectedProject('');
                  }
                  void refreshSandboxData();
                }}
                onUnauthorized={() => void loadAuthStatus()}
              />
            )}

            {activeNav === 'preview' && (
              <PreviewView
                projects={projects}
                selectedProject={selectedProject}
                onSelectProject={setSelectedProject}
                onOpenNewProject={handleOpenNewProject}
                onUnauthorized={() => void loadAuthStatus()}
              />
            )}

            {activeNav === 'git' && (
              <GitView
                projects={projects}
                selectedProject={selectedProject}
                onSelectProject={setSelectedProject}
                onProjectCloned={async () => {
                  await refreshSandboxData();
                }}
                onNavigate={handleNavigate}
                onUnauthorized={() => void loadAuthStatus()}
              />
            )}

            {activeNav === 'extensions' && (
              <ExtensionsView onUnauthorized={() => void loadAuthStatus()} />
            )}

            {activeNav === 'settings' && (
              <SettingsView
                authStatus={authStatus}
                onPasswordChanged={(expiresAt, updatedAt) => {
                  setAuthStatus((prev) =>
                    prev
                      ? {
                          ...prev,
                          activeSessionCount: 1,
                          sessionExpiresAt: expiresAt,
                          passwordUpdatedAt: updatedAt,
                        }
                      : prev
                  );
                }}
                onDefaultAgentChanged={setDefaultAgent}
                onAgyStatusChanged={setAgyStatus}
                onSignOut={handleSignOut}
                onRevokeAll={handleRevokeAll}
                onUnauthorized={() => void loadAuthStatus()}
              />
            )}

            {activeNav === 'system' && (
              <SystemView
                health={health}
                openApiDoc={openApiDoc}
                agyStatus={agyStatus}
                loading={sandboxLoading}
                error={sandboxError}
                sandboxConfigured={authStatus.sandboxConfigured}
                onRefresh={() => void refreshSandboxData()}
              />
            )}
          </div>
        </main>

        {/* Mobile Bottom Navigation */}
        <nav
          aria-label="Mobile primary navigation"
          className="fixed inset-x-0 bottom-0 z-30 border-t border-[#D8D5CD] bg-[#FCFBF8]/95 px-2 pb-[max(6px,env(safe-area-inset-bottom))] pt-1.5 backdrop-blur lg:hidden"
        >
          <ul className="mx-auto flex max-w-lg items-stretch justify-between gap-1">
            {primaryMobileNav.map((item) => {
              const active = activeNav === item.id;
              const Icon = item.icon;
              return (
                <li key={item.id} className="flex-1">
                  <button
                    type="button"
                    onClick={() => handleNavigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`flex min-h-[52px] w-full flex-col items-center justify-center gap-1 rounded-lg px-1 text-[11px] font-medium transition-colors ${
                      active ? 'bg-[#FEF2F2] text-[#B91721]' : 'text-[#525866] hover:bg-[#F5F3EE]'
                    }`}
                  >
                    <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
                    {item.label}
                  </button>
                </li>
              );
            })}
            <li className="flex-1">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-expanded={mobileMenuOpen}
                className={`flex min-h-[52px] w-full flex-col items-center justify-center gap-1 rounded-lg px-1 text-[11px] font-medium transition-colors ${
                  mobileMenuOpen || moreMobileNav.some((item) => item.id === activeNav)
                    ? 'bg-[#FEF2F2] text-[#B91721]'
                    : 'text-[#525866] hover:bg-[#F5F3EE]'
                }`}
              >
                <Ellipsis className="h-[18px] w-[18px]" aria-hidden="true" />
                More
              </button>
            </li>
          </ul>
        </nav>

        {/* Mobile More Sheet */}
        {mobileMenuOpen && (
          <div
            className="fixed inset-0 z-40 flex items-end bg-[#17191E]/50 p-0 lg:hidden"
            role="dialog"
            aria-modal="true"
            aria-label="More navigation"
            onClick={() => setMobileMenuOpen(false)}
          >
            <div
              className="w-full rounded-t-2xl border-t border-[#E3E0D8] bg-[#FCFBF8] px-5 pb-[max(24px,env(safe-area-inset-bottom))] pt-5"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-[#CFCCC4]" aria-hidden="true" />
              <div className="flex items-center justify-between">
                <div>
                  <p className="eyebrow">More</p>
                  <p className="mt-0.5 text-sm text-[#525866]">Current view: {activeLabel}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label="Close more navigation"
                  className="icon-button"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              <ul className="mt-4 space-y-2">
                {moreMobileNav.map((item) => {
                  const active = activeNav === item.id;
                  const Icon = item.icon;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => handleNavigate(item.id)}
                        aria-current={active ? 'page' : undefined}
                        className={`flex min-h-[52px] w-full items-center justify-between rounded-xl border px-4 text-sm font-medium transition-colors ${
                          active
                            ? 'border-[#D91E2A]/30 bg-[#FEF2F2] text-[#B91721]'
                            : 'border-[#E3E0D8] bg-[#FCFBF8] text-[#1B1E24] hover:bg-[#F5F3EE]'
                        }`}
                      >
                        <span className="flex items-center gap-3">
                          <Icon className="h-4 w-4" aria-hidden="true" />
                          {item.label}
                        </span>
                        {active && <span className="badge badge-error">Current</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
      </div>

      {/* Create Project Dialog */}
      {newProjectOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#17191E]/50 p-4 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby={createTitleId}
          onClick={() => {
            if (!creatingProject) setNewProjectOpen(false);
          }}
        >
          <div
            className="card w-full max-w-md p-6"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="eyebrow">Workspace</p>
                <h2 id={createTitleId} className="mt-1 text-xl font-semibold tracking-[-0.02em] text-[#1B1E24]">
                  New project folder
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setNewProjectOpen(false)}
                disabled={creatingProject}
                aria-label="Close dialog"
                className="icon-button -mr-2 -mt-2"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="mt-2 text-sm leading-6 text-[#525866]">
              Creates an empty directory inside <span className="font-mono text-[#1B1E24]">/workspace</span> and opens it in Chat.
            </p>

            <form onSubmit={handleCreateProject} className="mt-5 space-y-5" noValidate>
              <div>
                <label htmlFor={createInputId} className="label">
                  Folder name
                </label>
                <input
                  id={createInputId}
                  type="text"
                  value={newProjectName}
                  onChange={(event) => setNewProjectName(event.target.value)}
                  placeholder="my-app"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  className="field mt-2 font-mono"
                />
                <p className="mt-2 text-xs leading-5 text-[#5C6370]">
                  Lowercase letters, numbers, dots, underscores, or hyphens.
                </p>
              </div>

              {createProjectError && (
                <p role="alert" className="alert-error">
                  {createProjectError}
                </p>
              )}

              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={() => setNewProjectOpen(false)}
                  disabled={creatingProject}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button type="submit" disabled={creatingProject} className="btn btn-primary">
                  {creatingProject ? 'Creating...' : 'Create and open'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
