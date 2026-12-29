import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import {
  ArrowUp,
  Bot,
  Braces,
  FolderKanban,
  FolderOpen,
  History,
  MessageSquare,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  UsersRound,
} from 'lucide-react';
import { apiRequest, formatBytes, formatRelativeDate } from '../lib/api';
import type {
  AgentKind,
  AgyStatus,
  ApiError,
  ChatMessage,
  ChatMode,
  ChatSessionDetail,
  ChatSessionSummary,
  NavSection,
  ProjectEntry,
  ProjectFileEntry,
  ProjectFilesResponse,
  ToolEvent,
} from '../shared/types';
import { ConfirmDialog } from './ConfirmDialog';
import { GroupChatPanel } from './GroupChatPanel';
import { LiveVoiceBar } from './LiveVoiceBar';
import type { VoiceTaskResult } from './LiveVoiceBar';

interface ChatViewProps {
  projects: ProjectEntry[];
  selectedProject: string;
  defaultAgent?: AgentKind;
  agyStatus?: AgyStatus | null;
  sandboxError: ApiError | null;
  onSelectProject: (project: string) => void;
  onOpenNewProject: () => void;
  onNavigate: (section: NavSection) => void;
  onUnauthorized: () => void;
}

const AGENT_LABELS: Record<AgentKind, string> = {
  opencode: 'OpenCode',
  agy: 'Antigravity',
};

const MODE_LABELS: Record<ChatMode, string> = {
  opencode: 'OpenCode',
  agy: 'Antigravity',
  group: 'Group',
};

const MODE_ICONS: Record<ChatMode, typeof Braces> = {
  opencode: Braces,
  agy: Bot,
  group: UsersRound,
};

const PROMPT_SUGGESTIONS = [
  {
    label: 'Map the codebase',
    prompt: 'Map this project structure and explain the main entry points and architecture.',
  },
  {
    label: 'Find a likely bug',
    prompt: 'Review this project for the highest-risk bug or failure mode and explain how to fix it.',
  },
  {
    label: 'Plan the next change',
    prompt: 'Summarize what this project does and propose the next concrete improvement with a short plan.',
  },
];

export function ChatView({
  projects,
  selectedProject,
  defaultAgent = 'opencode',
  agyStatus,
  sandboxError,
  onSelectProject,
  onOpenNewProject,
  onNavigate,
  onUnauthorized,
}: ChatViewProps) {
  const [chatMode, setChatMode] = useState<ChatMode>(defaultAgent);
  const agyNeedsLogin = Boolean(agyStatus && !agyStatus.signedIn);
  const agentBlocked = agyNeedsLogin && chatMode === 'agy';
  const [groupRunning, setGroupRunning] = useState(false);
  const agentTouchedRef = useRef(false);

  const selectedAgent: AgentKind = chatMode === 'agy' ? 'agy' : 'opencode';

  useEffect(() => {
    if (!agentTouchedRef.current) {
      setChatMode(defaultAgent);
    }
  }, [defaultAgent]);

  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<ChatSessionDetail | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);

  const [creatingSession, setCreatingSession] = useState(false);
  const [promptText, setPromptText] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamStatus, setStreamStatus] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);

  const [showFiles, setShowFiles] = useState(false);
  const [files, setFiles] = useState<ProjectFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<ChatSessionSummary | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const streamAbortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const agentLabel = AGENT_LABELS[selectedAgent];

  const loadSessions = useCallback(
    async (project: string, agent: AgentKind) => {
      if (!project) {
        setSessions([]);
        setActiveSessionId(null);
        setActiveSession(null);
        return;
      }
      setSessionsLoading(true);
      setSessionsError(null);
      try {
        const res = await apiRequest<{ sessions: ChatSessionSummary[] }>(
          `/api/chat/sessions?project=${encodeURIComponent(project)}&agent=${encodeURIComponent(agent)}`
        );
        setSessions(res.sessions);
        setActiveSessionId((prev) => {
          if (prev && res.sessions.some((s) => s.id === prev)) return prev;
          return res.sessions[0]?.id ?? null;
        });
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setSessionsError(apiErr.error || 'Could not load saved chats.');
      } finally {
        setSessionsLoading(false);
      }
    },
    [onUnauthorized]
  );

  const loadSessionDetail = useCallback(
    async (id: string | null) => {
      if (!id) {
        setActiveSession(null);
        return;
      }
      setSessionLoading(true);
      setChatError(null);
      try {
        const res = await apiRequest<{ session: ChatSessionDetail }>(
          `/api/chat/sessions/${encodeURIComponent(id)}`
        );
        setActiveSession(res.session);
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setChatError(apiErr.error || 'Could not load chat history.');
        setActiveSession(null);
      } finally {
        setSessionLoading(false);
      }
    },
    [onUnauthorized]
  );

  const loadFiles = useCallback(
    async (project: string) => {
      if (!project) {
        setFiles([]);
        return;
      }
      setFilesLoading(true);
      setFilesError(null);
      try {
        const res = await apiRequest<ProjectFilesResponse>(
          `/api/projects/${encodeURIComponent(project)}/files`
        );
        setFiles(res.files);
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setFilesError(apiErr.error || 'Could not list project files.');
      } finally {
        setFilesLoading(false);
      }
    },
    [onUnauthorized]
  );

  useEffect(() => {
    if (chatMode !== 'group') {
      void loadSessions(selectedProject, selectedAgent);
    }
    if (showFiles && selectedProject) {
      void loadFiles(selectedProject);
    }
  }, [chatMode, selectedProject, selectedAgent, loadSessions, loadFiles, showFiles]);

  useEffect(() => {
    if (chatMode !== 'group') {
      void loadSessionDetail(activeSessionId);
    }
  }, [chatMode, activeSessionId, loadSessionDetail]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeSession?.messages.length, streaming]);

  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort();
    };
  }, []);

  async function createNewChat(): Promise<ChatSessionDetail | null> {
    if (!selectedProject) {
      setChatError('Create or select a project folder first.');
      return null;
    }
    setCreatingSession(true);
    setChatError(null);
    try {
      const res = await apiRequest<{ session: ChatSessionDetail }>('/api/chat/sessions', {
        method: 'POST',
        body: { project: selectedProject, agent: selectedAgent, title: 'New chat' },
      });
      setActiveSession(res.session);
      setActiveSessionId(res.session.id);
      await loadSessions(selectedProject, selectedAgent);
      return res.session;
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return null;
      }
      setChatError(apiErr.error || `Could not create ${agentLabel} session.`);
      return null;
    } finally {
      setCreatingSession(false);
    }
  }

  async function handleStop() {
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    setStreaming(false);
    setStreamStatus(null);
    if (activeSessionId) {
      try {
        await apiRequest(`/api/chat/sessions/${encodeURIComponent(activeSessionId)}/abort`, {
          method: 'POST',
        });
      } catch {
        // Ignore if run already ended.
      }
      await loadSessionDetail(activeSessionId);
    }
  }

  async function dispatchPromptText(trimmed: string): Promise<VoiceTaskResult> {
    if (!trimmed) {
      return { status: 'error', text: '', error: 'Empty prompt.' };
    }
    if (streaming) {
      return { status: 'error', text: '', error: `${agentLabel} is already running a task. Wait for it to finish or press Stop.` };
    }
    if (!selectedProject) {
      const msg = 'Select a project folder before sending a message.';
      setChatError(msg);
      return { status: 'error', text: '', error: msg };
    }
    if (selectedAgent === 'agy' && agyNeedsLogin) {
      const msg = 'Antigravity is not connected. Connect your Google account in Settings first.';
      setChatError(msg);
      return { status: 'error', text: '', error: msg };
    }

    setChatError(null);
    let targetSession = activeSession;
    if (
      !targetSession ||
      targetSession.project !== selectedProject ||
      targetSession.agent !== selectedAgent
    ) {
      targetSession = await createNewChat();
      if (!targetSession) {
        return { status: 'error', text: '', error: `Could not start ${agentLabel} chat session.` };
      }
    }

    setPromptText('');
    setStreaming(true);
    setStreamStatus(`Connecting to ${agentLabel}...`);

    const abortController = new AbortController();
    streamAbortRef.current = abortController;

    let finalStatus: VoiceTaskResult['status'] = 'done';
    let finalText = '';
    let finalError: string | null = null;

    const optimisticUserMsg: ChatMessage = {
      id: `temp_user_${Date.now()}`,
      role: 'user',
      text: trimmed,
      tools: [],
      status: 'done',
      createdAt: new Date().toISOString(),
    };
    const optimisticAssistantId = `temp_assistant_${Date.now()}`;
    const optimisticAssistantMsg: ChatMessage = {
      id: optimisticAssistantId,
      role: 'assistant',
      text: '',
      tools: [],
      status: 'streaming',
      createdAt: new Date().toISOString(),
    };

    let currentAssistantId = optimisticAssistantId;

    setActiveSession((prev) =>
      prev
        ? {
            ...prev,
            title:
              prev.title === 'New chat' || prev.title === prev.project
                ? trimmed.replace(/\s+/g, ' ').slice(0, 64)
                : prev.title,
            messages: [...prev.messages, optimisticUserMsg, optimisticAssistantMsg],
          }
        : prev
    );

    try {
      const response = await fetch(
        `/api/chat/sessions/${encodeURIComponent(targetSession.id)}/messages`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'X-Requested-With': 'Redline',
          },
          body: JSON.stringify({ text: trimmed }),
          signal: abortController.signal,
        }
      );

      if (response.status === 401) {
        onUnauthorized();
        return { status: 'error', text: '', error: 'Session expired. Please sign in again.' };
      }
      if (!response.ok || !response.body) {
        const errPayload = await response.json().catch(() => ({ error: 'Request failed.' }));
        throw new Error(
          typeof errPayload.error === 'string'
            ? errPayload.error
            : `Chat request failed (HTTP ${response.status}).`
        );
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          sep = buffer.indexOf('\n\n');

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length === 0) continue;

          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (eventName === 'meta' && typeof payload.assistantMessageId === 'string') {
            const serverUser = payload.userMessage as ChatMessage | undefined;
            const nextAssistantId = payload.assistantMessageId;
            const prevAssistantId = currentAssistantId;
            currentAssistantId = nextAssistantId;
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    messages: prev.messages.map((m) => {
                      if (m.id === optimisticUserMsg.id && serverUser) return serverUser;
                      if (m.id === prevAssistantId) return { ...m, id: nextAssistantId };
                      return m;
                    }),
                  }
                : prev
            );
          } else if (eventName === 'conversation' && typeof payload.conversationId === 'string') {
            const convId = payload.conversationId;
            setActiveSession((prev) => (prev ? { ...prev, agentSessionId: convId } : prev));
          } else if (eventName === 'status') {
            setStreamStatus(
              payload.state === 'streaming'
                ? `Streaming from ${agentLabel}...`
                : `Connecting to ${agentLabel}...`
            );
          } else if (eventName === 'delta' && typeof payload.text === 'string') {
            const deltaText = payload.text;
            finalText += deltaText;
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    messages: prev.messages.map((m) =>
                      m.id === currentAssistantId ? { ...m, text: m.text + deltaText } : m
                    ),
                  }
                : prev
            );
          } else if (eventName === 'tool' && typeof payload.tool === 'string') {
            const toolEvt: ToolEvent = {
              id: typeof payload.id === 'string' ? payload.id : `${payload.tool}_${Date.now()}`,
              tool: payload.tool,
              status: typeof payload.status === 'string' ? payload.status : 'running',
              title: typeof payload.title === 'string' ? payload.title : undefined,
            };
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    messages: prev.messages.map((m) => {
                      if (m.id !== currentAssistantId) return m;
                      const idx = m.tools.findIndex((t) => t.id === toolEvt.id);
                      const nextTools =
                        idx >= 0
                          ? m.tools.map((t, i) => (i === idx ? toolEvt : t))
                          : [...m.tools, toolEvt];
                      return { ...m, tools: nextTools };
                    }),
                  }
                : prev
            );
          } else if (eventName === 'error') {
            const errMessage = typeof payload.message === 'string' ? payload.message : 'Agent error.';
            finalStatus = 'error';
            finalError = errMessage;
            setChatError(errMessage);
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    messages: prev.messages.map((m) =>
                      m.id === currentAssistantId
                        ? { ...m, status: 'error', error: errMessage }
                        : m
                    ),
                  }
                : prev
            );
          } else if (eventName === 'done') {
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    agentSessionId:
                      typeof payload.conversationId === 'string' && payload.conversationId
                        ? payload.conversationId
                        : prev.agentSessionId,
                    messages: prev.messages.map((m) =>
                      m.id === currentAssistantId && m.status === 'streaming'
                        ? { ...m, status: 'done' }
                        : m
                    ),
                  }
                : prev
            );
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        finalStatus = 'stopped';
      } else {
        const message = err instanceof Error ? err.message : 'Streaming connection interrupted.';
        finalStatus = 'error';
        finalError = message;
        setChatError(message);
        setActiveSession((prev) =>
          prev
            ? {
                ...prev,
                messages: prev.messages.map((m) =>
                  m.id === currentAssistantId ? { ...m, status: 'error', error: message } : m
                ),
              }
            : prev
        );
      }
    } finally {
      streamAbortRef.current = null;
      setStreaming(false);
      setStreamStatus(null);
      await loadSessions(selectedProject, selectedAgent);
      if (showFiles) {
        await loadFiles(selectedProject);
      }
    }

    return { status: finalStatus, text: finalText, error: finalError };
  }

  function handleSendPrompt(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const trimmed = promptText.trim();
    if (!trimmed || streaming) return;
    void dispatchPromptText(trimmed);
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSendPrompt();
    }
  }

  async function handleConfirmDeleteSession() {
    if (!deleteTarget) return;
    setDeletingSession(true);
    setDeleteError(null);
    try {
      await apiRequest(`/api/chat/sessions/${encodeURIComponent(deleteTarget.id)}`, {
        method: 'DELETE',
      });
      const deletedId = deleteTarget.id;
      setDeleteTarget(null);
      if (activeSessionId === deletedId) {
        setActiveSessionId(null);
        setActiveSession(null);
      }
      await loadSessions(selectedProject, selectedAgent);
    } catch (err) {
      const apiErr = err as ApiError;
      setDeleteError(apiErr.error || 'Could not delete chat.');
    } finally {
      setDeletingSession(false);
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="eyebrow">
            Workspace / {selectedProject ? <span className="font-mono normal-case tracking-normal">{selectedProject}</span> : 'no project'}
          </p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-[-0.03em] text-[#1B1E24] sm:text-[32px]">
            Chat
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-6 text-[#525866]">
            Direct OpenCode or Google Antigravity inside the sandbox, or put both agents in one moderated discussion.
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenNewProject}
          disabled={Boolean(sandboxError) || streaming || groupRunning}
          className="btn btn-secondary w-fit shrink-0"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          New project
        </button>
      </header>

      {/* Workspace controls */}
      <div className="card flex flex-col gap-4 p-4 sm:p-5 xl:flex-row xl:items-end xl:justify-between">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="min-w-[200px]">
            <label htmlFor="chat-project-picker" className="label">
              Project folder
            </label>
            <select
              id="chat-project-picker"
              value={selectedProject}
              onChange={(event) => onSelectProject(event.target.value)}
              disabled={projects.length === 0 || streaming || groupRunning}
              className="field mt-2 font-mono text-sm"
            >
              {projects.length === 0 ? (
                <option value="">No projects yet</option>
              ) : (
                projects.map((project) => (
                  <option key={project.name} value={project.name}>
                    {project.name}
                  </option>
                ))
              )}
            </select>
          </div>

          <div>
            <span className="label">Agent</span>
            <div
              role="group"
              aria-label="Coding agent picker"
              className="mt-2 inline-flex w-full rounded-lg border border-[#D8D5CD] bg-[#F5F3EE] p-1 sm:w-auto"
            >
              {(['opencode', 'agy', 'group'] as ChatMode[]).map((mode) => {
                const active = chatMode === mode;
                const Icon = MODE_ICONS[mode];
                return (
                  <button
                    key={mode}
                    type="button"
                    disabled={streaming || groupRunning}
                    aria-pressed={active}
                    onClick={() => {
                      agentTouchedRef.current = true;
                      setChatMode(mode);
                      setChatError(null);
                    }}
                    className={`inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-md px-4 text-sm font-medium transition-colors disabled:opacity-60 sm:flex-none ${
                      active
                        ? 'bg-[#FCFBF8] text-[#1B1E24] shadow-[0_1px_2px_rgba(27,30,36,0.12)]'
                        : 'text-[#525866] hover:text-[#1B1E24]'
                    }`}
                  >
                    <Icon className={`h-4 w-4 ${active ? 'text-[#D91E2A]' : ''}`} aria-hidden="true" />
                    {MODE_LABELS[mode]}
                    {mode === 'agy' && agyNeedsLogin && (
                      <span className="h-1.5 w-1.5 rounded-full bg-[#B45309]" aria-label="Sign-in needed" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {chatMode !== 'group' && (
          <div className="flex flex-wrap items-center gap-2.5 xl:justify-end">
            <button
              type="button"
              onClick={() => {
                const next = !showFiles;
                setShowFiles(next);
                if (next && selectedProject) void loadFiles(selectedProject);
              }}
              disabled={!selectedProject}
              aria-pressed={showFiles}
              className={`btn min-h-[44px] px-3.5 ${
                showFiles ? 'border-[#1B1E24] bg-[#1B1E24] text-white' : 'btn-secondary'
              }`}
            >
              <FolderOpen className="h-4 w-4" aria-hidden="true" />
              {showFiles ? 'Hide files' : 'Project files'}
            </button>

            <button
              type="button"
              onClick={() => void createNewChat()}
              disabled={!selectedProject || creatingSession || streaming || Boolean(sandboxError)}
              className="btn btn-secondary min-h-[44px] px-3.5"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {creatingSession ? 'Creating...' : 'New chat'}
            </button>
          </div>
        )}
      </div>

      {!sandboxError && agyNeedsLogin && (chatMode === 'agy' || chatMode === 'group') && (
        <div
          role="status"
          className="flex flex-col gap-3 rounded-xl border border-[#E0A11A]/40 bg-[#FFF8E8] px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div>
            <p className="text-sm font-semibold text-[#7A4B00]">Google Antigravity isn&apos;t connected yet</p>
            <p className="mt-0.5 text-sm leading-6 text-[#7A4B00]">
              Connect your Google account once, then Antigravity can reply here and in group discussions.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="btn btn-secondary min-h-[44px] shrink-0"
          >
            Connect Google
          </button>
        </div>
      )}

      {sandboxError ? (
        <div role="alert" className="card p-6 sm:p-8">
          <span className="badge badge-error">Sandbox issue</span>
          <h2 className="mt-4 text-lg font-semibold tracking-[-0.02em] text-[#1B1E24]">
            {sandboxError.error}
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-[#525866]">
            OpenCode and Google Antigravity CLI run inside <span className="font-mono text-[#1B1E24]">redline-sandbox</span>. Deploy with Docker Compose and configure <span className="font-mono text-[#1B1E24]">SANDBOX_URL</span>, <span className="font-mono text-[#1B1E24]">SANDBOX_SECRET</span>, and <span className="font-mono text-[#1B1E24]">OPENCODE_SERVER_PASSWORD</span> to start chatting.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button type="button" onClick={() => onNavigate('system')} className="btn btn-primary">
              Inspect sandbox
            </button>
            <button type="button" onClick={() => onNavigate('settings')} className="btn btn-secondary">
              Connect accounts and keys
            </button>
          </div>
        </div>
      ) : projects.length === 0 ? (
        <div className="card flex flex-col items-center px-6 py-12 text-center sm:py-16">
          <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#FEF2F2] text-[#B91721]">
            <FolderKanban className="h-5 w-5" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-lg font-semibold tracking-[-0.02em] text-[#1B1E24]">No projects in /workspace</h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-[#525866]">
            Create a project folder to start chatting with {agentLabel}.
          </p>
          <button type="button" onClick={onOpenNewProject} className="btn btn-primary mt-6">
            <Plus className="h-4 w-4" aria-hidden="true" />
            New project
          </button>
        </div>
      ) : chatMode === 'group' ? (
        <GroupChatPanel
          project={selectedProject}
          agySignedIn={!agyNeedsLogin}
          onNavigate={onNavigate}
          onUnauthorized={onUnauthorized}
          onRunningChange={setGroupRunning}
        />
      ) : (
        <div className="grid flex-1 grid-cols-1 gap-5 lg:grid-cols-[248px_minmax(0,1fr)]">
          {/* Saved Sessions Column */}
          <aside aria-label="Saved chats" className="card p-4 lg:self-start">
            <div className="flex items-center justify-between pb-3">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[#1B1E24]">
                <History className="h-4 w-4 text-[#5C6370]" aria-hidden="true" />
                {agentLabel} history
              </h2>
              <span className="badge tabular-nums">{sessions.length}</span>
            </div>

            {sessionsLoading && sessions.length === 0 ? (
              <div className="space-y-2" aria-busy="true">
                {[0, 1].map((i) => (
                  <div key={i} className="h-12 animate-pulse rounded-lg bg-[#F5F3EE]" />
                ))}
              </div>
            ) : sessionsError ? (
              <p role="alert" className="text-xs text-[#B91C1C]">
                {sessionsError}
              </p>
            ) : sessions.length === 0 ? (
              <p className="text-xs leading-5 text-[#5C6370]">
                No saved {agentLabel} chats for{' '}
                <span className="font-mono text-[#1B1E24]">{selectedProject}</span> yet.
              </p>
            ) : (
              <ul className="max-h-[420px] space-y-1 overflow-y-auto pr-0.5">
                {sessions.map((session) => {
                  const active = session.id === activeSessionId;
                  return (
                    <li key={session.id} className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          if (!streaming) setActiveSessionId(session.id);
                        }}
                        disabled={streaming}
                        className={`min-h-[48px] min-w-0 flex-1 rounded-lg px-3 py-2 text-left transition-colors disabled:opacity-60 ${
                          active
                            ? 'bg-[#1B1E24] text-white'
                            : 'text-[#1B1E24] hover:bg-[#F5F3EE]'
                        }`}
                      >
                        <div className="truncate text-sm font-medium">{session.title}</div>
                        <div
                          className={`mt-0.5 text-xs tabular-nums ${
                            active ? 'text-[#C7C9D0]' : 'text-[#5C6370]'
                          }`}
                        >
                          {session.messageCount} messages
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget(session);
                        }}
                        disabled={streaming}
                        aria-label={`Delete chat ${session.title}`}
                        className="icon-button shrink-0 text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-40"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          {/* Main Thread + Optional Files Drawer */}
          <div className="flex min-w-0 flex-col gap-4">
            <div className="card flex min-h-[560px] min-w-0 flex-col overflow-hidden">
              {showFiles && (
                <div className="border-b border-[#E3E0D8] bg-[#F5F3EE] p-4">
                  <div className="flex items-center justify-between gap-4 pb-3">
                    <h3 className="text-sm font-semibold text-[#1B1E24]">
                      Files in <span className="font-mono">{selectedProject}</span>
                    </h3>
                    <button
                      type="button"
                      onClick={() => void loadFiles(selectedProject)}
                      disabled={filesLoading}
                      className="btn btn-secondary min-h-[44px] px-3 text-xs"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${filesLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                      Refresh
                    </button>
                  </div>

                  {filesError ? (
                    <p className="text-xs text-[#B91C1C]">{filesError}</p>
                  ) : files.length === 0 ? (
                    <p className="text-xs text-[#525866]">Folder is currently empty.</p>
                  ) : (
                    <ul className="max-h-48 divide-y divide-[#E3E0D8] overflow-y-auto rounded-lg border border-[#E3E0D8] bg-[#FCFBF8] text-xs">
                      {files.map((file) => (
                        <li key={file.path} className="flex items-center justify-between gap-4 px-3 py-2 font-mono">
                          <span className="truncate text-[#1B1E24]">
                            {file.type === 'dir' ? `${file.path}/` : file.path}
                          </span>
                          <span className="shrink-0 text-[#5C6370] tabular-nums">
                            {file.type === 'dir' ? 'dir' : formatBytes(file.size)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Transcript */}
              <div className="flex-1 overflow-y-auto p-5 sm:p-6">
                {sessionLoading ? (
                  <div className="space-y-4" aria-busy="true">
                    <div className="h-12 w-2/3 animate-pulse rounded-lg bg-[#F5F3EE]" />
                    <div className="h-24 w-5/6 animate-pulse rounded-lg bg-[#F5F3EE]" />
                  </div>
                ) : !activeSession || activeSession.messages.length === 0 ? (
                  <div className="flex h-full min-h-[340px] flex-col items-center justify-center py-4 text-center">
                    <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#FEF2F2] text-[#B91721]">
                      <MessageSquare className="h-5 w-5" aria-hidden="true" />
                    </span>
                    <h2 className="mt-4 text-lg font-semibold tracking-[-0.02em] text-[#1B1E24]">
                      Start a conversation in <span className="font-mono">{selectedProject}</span>
                    </h2>
                    <p className="mt-2 max-w-lg text-sm leading-6 text-[#525866]">
                      {agentBlocked
                        ? 'Antigravity needs a Google connection before it can run. Open Settings to connect it, or switch to OpenCode or Group.'
                        : selectedAgent === 'agy'
                          ? 'Antigravity runs in a pseudo-terminal through agy -p and keeps one conversation across messages.'
                          : 'OpenCode streams replies and tool calls live from opencode serve inside redline-sandbox.'}
                    </p>
                    <div className="mt-6 grid w-full max-w-2xl grid-cols-1 gap-2.5 sm:grid-cols-3">
                      {PROMPT_SUGGESTIONS.map((suggestion, index) => (
                        <button
                          key={suggestion.label}
                          type="button"
                          disabled={agentBlocked || streaming || creatingSession}
                          onClick={() => setPromptText(suggestion.prompt)}
                          className="min-h-[72px] rounded-xl border border-[#E3E0D8] bg-[#FCFBF8] p-3 text-left transition-colors hover:border-[#8B877E] hover:bg-[#FCFBF8] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <span className="eyebrow block text-[#B91721]">0{index + 1}</span>
                          <span className="mt-1 block text-sm font-medium text-[#1B1E24]">{suggestion.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-6">
                    {activeSession.agent === 'agy' && activeSession.agentSessionId && (
                      <p className="border-b border-[#E3E0D8] pb-3 font-mono text-xs text-[#5C6370]">
                        Conversation ID: {activeSession.agentSessionId}
                      </p>
                    )}

                    {activeSession.messages.map((message) => (
                      <article
                        key={message.id}
                        className={message.role === 'user' ? 'ml-auto max-w-[88%]' : 'max-w-[94%]'}
                      >
                        <div
                          className={`flex items-center gap-2 text-xs text-[#5C6370] ${
                            message.role === 'user' ? 'justify-end' : ''
                          }`}
                        >
                          <span className="font-medium text-[#1B1E24]">
                            {message.role === 'user' ? 'You' : AGENT_LABELS[activeSession.agent]}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">{formatRelativeDate(message.createdAt)}</span>
                          {message.status === 'streaming' && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-medium text-[#B91721]">Streaming</span>
                            </>
                          )}
                          {message.status === 'stopped' && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>Stopped</span>
                            </>
                          )}
                        </div>

                        {message.tools.length > 0 && (
                          <ul className="mt-3 space-y-1 rounded-lg border border-[#E3E0D8] bg-[#F5F3EE] px-3 py-2 font-mono text-xs text-[#525866]">
                            {message.tools.map((tool) => (
                              <li key={tool.id} className="flex items-center justify-between gap-3">
                                <span className="truncate">
                                  {tool.tool}
                                  {tool.title ? ` · ${tool.title}` : ''}
                                </span>
                                <span className="shrink-0 text-[#1B1E24]">{tool.status}</span>
                              </li>
                            ))}
                          </ul>
                        )}

                        {message.role === 'user' ? (
                          <div className="mt-2 whitespace-pre-wrap break-words rounded-2xl rounded-tr-md bg-[#1B1E24] px-4 py-3 text-sm leading-6 text-[#F7F5F0]">
                            {message.text}
                          </div>
                        ) : (
                          <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-7 text-[#1B1E24]">
                            {message.text ||
                              (message.status === 'streaming' ? (
                                <span className="inline-flex items-center gap-2 text-[#5C6370]">
                                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#D91E2A]" aria-hidden="true" />
                                  {streamStatus || 'Waiting for reply...'}
                                </span>
                              ) : (
                                ''
                              ))}
                          </div>
                        )}

                        {message.error && (
                          <p role="alert" className="alert-error mt-3 text-xs">
                            {message.error}
                          </p>
                        )}
                      </article>
                    ))}
                    <div ref={messagesEndRef} />
                  </div>
                )}
              </div>

              {chatError && (
                <div className="px-4 pb-4 sm:px-6">
                  <p role="alert" className="alert-error">
                    {chatError}
                  </p>
                </div>
              )}

              {/* Voice + Composer */}
              <div className="border-t border-[#E3E0D8] bg-[#FAF9F5] px-4 py-4 sm:px-5">
                <LiveVoiceBar
                  project={selectedProject}
                  agent={selectedAgent}
                  disabled={Boolean(sandboxError) || !selectedProject || agentBlocked}
                  onRunTask={dispatchPromptText}
                  onUnauthorized={onUnauthorized}
                />

                <form onSubmit={handleSendPrompt} className="mt-3 space-y-3">
                  <label htmlFor="chat-composer" className="sr-only">
                    Message {agentLabel}
                  </label>
                  <div className="rounded-xl border border-[#8B877E] bg-[#FCFBF8] transition-shadow focus-within:border-[#D91E2A] focus-within:ring-4 focus-within:ring-[#D91E2A]/10">
                    <textarea
                      id="chat-composer"
                      rows={3}
                      value={promptText}
                      onChange={(event) => setPromptText(event.target.value)}
                      onKeyDown={handleComposerKeyDown}
                      disabled={streaming || creatingSession || agentBlocked}
                      placeholder={
                        agentBlocked
                          ? 'Connect Google in Settings to chat with Antigravity...'
                          : `Ask ${agentLabel} to work in ${selectedProject}...`
                      }
                      className="min-h-[92px] w-full resize-y rounded-xl bg-transparent px-4 py-3 text-base leading-6 text-[#1B1E24] placeholder:text-[#5C6370] focus:outline-none disabled:cursor-not-allowed disabled:bg-[#F5F3EE]"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#EEEAE2] px-3 py-2.5">
                      <p className="text-xs leading-5 text-[#5C6370]">
                        {agentBlocked
                          ? 'Antigravity is disconnected. Connect Google in Settings to continue.'
                          : streamStatus || `${agentLabel} · Enter to send · Shift+Enter for newline`}
                      </p>

                      {streaming ? (
                        <button
                          type="button"
                          onClick={() => void handleStop()}
                          className="btn btn-danger min-h-[44px] px-5"
                        >
                          <Square className="h-4 w-4" aria-hidden="true" />
                          Stop task
                        </button>
                      ) : (
                        <button
                          type="submit"
                          disabled={!promptText.trim() || creatingSession || agentBlocked}
                          className="btn btn-primary min-h-[44px] px-5"
                        >
                          <ArrowUp className="h-4 w-4" aria-hidden="true" />
                          Send prompt
                        </button>
                      )}
                    </div>
                  </div>
                </form>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={`Delete chat "${deleteTarget?.title || ''}"?`}
        description="This removes the saved conversation history from Redline. Project files in /workspace are not affected."
        confirmLabel="Delete chat"
        busy={deletingSession}
        error={deleteError}
        onCancel={() => {
          if (!deletingSession) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={handleConfirmDeleteSession}
      />
    </div>
  );
}
