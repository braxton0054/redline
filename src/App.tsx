import { useCallback, useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { Menu, X } from 'lucide-react';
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

const NAV_ITEMS: Array<{ id: NavSection; label: string }> = [
  { id: 'chat', label: 'Chat' },
  { id: 'projects', label: 'Projects' },
  { id: 'preview', label: 'Preview' },
  { id: 'git', label: 'Git' },
  { id: 'extensions', label: 'Skills' },
  { id: 'settings', label: 'Settings' },
  { id: 'system', label: 'Sandbox' },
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

  if (authLoading) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-white px-6">
        <RedlineMark />
        <p className="mt-4 text-sm text-[#4B5563]">Loading Redline...</p>
      </div>
    );
  }

  if (authError && !authStatus) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-white px-6">
        <div className="w-full max-w-sm">
          <RedlineMark />
          <h1 className="mt-8 text-xl font-semibold text-[#1F2937]">Server unavailable</h1>
          <p className="mt-2 text-sm leading-6 text-[#4B5563]">{authError}</p>
          <button
            type="button"
            onClick={() => {
              setAuthLoading(true);
              void loadAuthStatus();
            }}
            className="mt-6 min-h-[48px] w-full bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721]"
          >
            Retry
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

  return (
    <div className="flex min-h-screen flex-col bg-white text-[#1F2937] lg:flex-row">
      {/* Mobile Header */}
      <header className="sticky top-0 z-30 flex min-h-[64px] items-center justify-between border-b border-[#E5E7EB] bg-white px-4 lg:hidden">
        <RedlineMark compact />
        <button
          type="button"
          onClick={() => setMobileMenuOpen((prev) => !prev)}
          aria-expanded={mobileMenuOpen}
          aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
          className="flex min-h-[48px] min-w-[48px] items-center justify-center text-[#1F2937]"
        >
          {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
        </button>
      </header>

      {/* Mobile Nav Drawer */}
      {mobileMenuOpen && (
        <nav
          aria-label="Mobile navigation"
          className="border-b border-[#E5E7EB] bg-white px-4 py-3 lg:hidden"
        >
          <ul className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const active = activeNav === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => handleNavigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`flex min-h-[48px] w-full items-center px-3 text-left text-sm font-medium transition-colors ${
                      active
                        ? 'bg-[#F7F7F8] text-[#D91E2A]'
                        : 'text-[#4B5563] hover:bg-[#F7F7F8] hover:text-[#1F2937]'
                    }`}
                  >
                    {item.label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      )}

      {/* Desktop Sidebar */}
      <aside className="hidden w-[236px] shrink-0 flex-col border-r border-[#E5E7EB] bg-white lg:flex">
        <div className="flex min-h-[72px] items-center border-b border-[#E5E7EB] px-6">
          <RedlineMark />
        </div>

        <nav aria-label="Primary navigation" className="flex-1 px-4 py-6">
          <ul className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const active = activeNav === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => handleNavigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`flex min-h-[48px] w-full items-center whitespace-nowrap px-4 text-left text-sm font-medium transition-colors ${
                      active
                        ? 'bg-[#F7F7F8] text-[#D91E2A]'
                        : 'text-[#4B5563] hover:bg-[#F7F7F8] hover:text-[#1F2937]'
                    }`}
                  >
                    {item.label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="border-t border-[#E5E7EB] px-6 py-5 text-xs text-[#6B7280]">
          Single-user instance
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 px-5 py-6 sm:px-8 lg:px-10 lg:py-8">
        <div className="mx-auto w-full max-w-[1160px]">
          {activeNav === 'chat' && (
            <ChatView
              projects={projects}
              selectedProject={selectedProject}
              defaultAgent={defaultAgent}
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

      {/* Create Project Dialog */}
      {newProjectOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2937]/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby={createTitleId}
          onClick={() => {
            if (!creatingProject) setNewProjectOpen(false);
          }}
        >
          <div
            className="w-full max-w-md border border-[#E5E7EB] bg-white p-6"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <h2 id={createTitleId} className="text-lg font-semibold text-[#1F2937]">
                New project folder
              </h2>
              <button
                type="button"
                onClick={() => setNewProjectOpen(false)}
                disabled={creatingProject}
                aria-label="Close dialog"
                className="-mr-2 -mt-2 flex min-h-[48px] min-w-[48px] items-center justify-center text-[#4B5563] hover:text-[#1F2937] disabled:opacity-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="mt-2 text-sm leading-6 text-[#4B5563]">
              Creates an empty directory inside <span className="font-mono text-[#1F2937]">/workspace</span> and opens it in Chat.
            </p>

            <form onSubmit={handleCreateProject} className="mt-5 space-y-5" noValidate>
              <div>
                <label htmlFor={createInputId} className="block text-sm font-medium text-[#1F2937]">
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
                  className="mt-2 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 font-mono text-sm text-[#1F2937] placeholder:text-[#6B7280] focus:border-[#D91E2A] focus:outline-none"
                />
                <p className="mt-2 text-xs text-[#6B7280]">
                  Lowercase letters, numbers, dots, underscores, or hyphens.
                </p>
              </div>

              {createProjectError && (
                <p
                  role="alert"
                  className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]"
                >
                  {createProjectError}
                </p>
              )}

              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={() => setNewProjectOpen(false)}
                  disabled={creatingProject}
                  className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-5 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8] disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingProject}
                  className="min-h-[48px] whitespace-nowrap bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:opacity-60"
                >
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
