import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { FolderOpen, Plus, RefreshCw, Square } from 'lucide-react';
import { apiRequest, formatBytes, formatRelativeDate } from '../lib/api';
import type {
  AgentKind,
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

export function ChatView({
  projects,
  selectedProject,
  defaultAgent = 'opencode',
  sandboxError,
  onSelectProject,
  onOpenNewProject,
  onNavigate,
  onUnauthorized,
}: ChatViewProps) {
  const [chatMode, setChatMode] = useState<ChatMode>(defaultAgent);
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
    <div className="flex min-h-[calc(100vh-8rem)] flex-col gap-6">
      {/* Toolbar: Project Picker, Agent Picker, Files, New Chat */}
      <div className="flex flex-col gap-4 border-b border-[#E5E7EB] pb-5 xl:flex-row xl:items-end xl:justify-between">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="min-w-[200px]">
            <label htmlFor="chat-project-picker" className="block text-xs font-medium text-[#4B5563]">
              Project folder
            </label>
            <select
              id="chat-project-picker"
              value={selectedProject}
              onChange={(event) => onSelectProject(event.target.value)}
              disabled={projects.length === 0 || streaming || groupRunning}
              className="mt-1.5 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-3.5 font-mono text-sm text-[#1F2937] focus:border-[#D91E2A] focus:outline-none disabled:bg-[#F7F7F8] disabled:text-[#6B7280]"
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
            <span className="block text-xs font-medium text-[#4B5563]">Agent</span>
            <div
              role="group"
              aria-label="Coding agent picker"
              className="mt-1.5 inline-flex border border-[#D1D5DB] bg-[#F7F7F8]"
            >
              {(['opencode', 'agy', 'group'] as ChatMode[]).map((mode) => {
                const active = chatMode === mode;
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
                    className={`min-h-[48px] whitespace-nowrap px-4 text-sm font-medium transition-colors disabled:opacity-60 ${
                      active
                        ? 'bg-white text-[#D91E2A]'
                        : 'text-[#4B5563] hover:text-[#1F2937]'
                    }`}
                  >
                    {MODE_LABELS[mode]}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={onOpenNewProject}
            disabled={Boolean(sandboxError) || streaming || groupRunning}
            className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus className="h-4 w-4" />
            New project
          </button>

          {chatMode !== 'group' && (
            <>
              <button
                type="button"
                onClick={() => {
                  const next = !showFiles;
                  setShowFiles(next);
                  if (next && selectedProject) void loadFiles(selectedProject);
                }}
                disabled={!selectedProject}
                className={`inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border px-4 text-sm font-medium transition-colors disabled:opacity-45 ${
                  showFiles
                    ? 'border-[#1F2937] bg-[#F7F7F8] text-[#1F2937]'
                    : 'border-[#D1D5DB] bg-white text-[#1F2937] hover:bg-[#F7F7F8]'
                }`}
              >
                <FolderOpen className="h-4 w-4" />
                {showFiles ? 'Hide files' : 'Project files'}
              </button>

              <button
                type="button"
                onClick={() => void createNewChat()}
                disabled={!selectedProject || creatingSession || streaming || Boolean(sandboxError)}
                className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-4 text-sm font-medium text-[#1F2937] transition-colors hover:bg-[#F7F7F8] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {creatingSession ? 'Creating...' : 'New chat'}
              </button>
            </>
          )}
        </div>
      </div>

      {sandboxError ? (
        <div role="alert" className="border border-[#D91E2A]/30 bg-white p-6 sm:p-8">
          <p className="text-sm font-medium text-[#D91E2A]">Sandbox not connected</p>
          <h2 className="mt-2 text-lg font-semibold text-[#1F2937]">{sandboxError.error}</h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-[#4B5563]">
            OpenCode and Google Antigravity CLI run inside <span className="font-mono text-[#1F2937]">redline-sandbox</span>. Deploy with Docker Compose and configure <span className="font-mono text-[#1F2937]">SANDBOX_URL</span>, <span className="font-mono text-[#1F2937]">SANDBOX_SECRET</span>, and <span className="font-mono text-[#1F2937]">OPENCODE_SERVER_PASSWORD</span> to start chatting.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => onNavigate('system')}
              className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-5 text-sm font-medium text-[#1F2937] hover:bg-[#F7F7F8]"
            >
              Inspect sandbox
            </button>
            <button
              type="button"
              onClick={() => onNavigate('settings')}
              className="min-h-[48px] whitespace-nowrap border border-[#D1D5DB] bg-white px-5 text-sm font-medium text-[#1F2937] hover:bg-[#F7F7F8]"
            >
              Connect accounts &amp; keys
            </button>
          </div>
        </div>
      ) : projects.length === 0 ? (
        <div className="border border-[#E5E7EB] bg-[#F7F7F8] px-6 py-12 text-center">
          <h2 className="text-lg font-semibold text-[#1F2937]">No projects in /workspace</h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-[#4B5563]">
            Create a project folder to start chatting with {agentLabel}.
          </p>
          <button
            type="button"
            onClick={onOpenNewProject}
            className="mt-6 min-h-[48px] whitespace-nowrap bg-[#D91E2A] px-6 text-sm font-medium text-white transition-colors hover:bg-[#B91721]"
          >
            New project
          </button>
        </div>
      ) : chatMode === 'group' ? (
        <GroupChatPanel
          project={selectedProject}
          onNavigate={onNavigate}
          onUnauthorized={onUnauthorized}
          onRunningChange={setGroupRunning}
        />
      ) : (
        <div className="grid flex-1 grid-cols-1 gap-6 lg:grid-cols-[240px_1fr]">
          {/* Saved Sessions Column */}
          <aside aria-label="Saved chats" className="border-b border-[#E5E7EB] pb-6 lg:border-b-0 lg:border-r lg:pb-0 lg:pr-6">
            <div className="flex items-center justify-between pb-3">
              <h2 className="text-sm font-semibold text-[#1F2937]">{agentLabel} history</h2>
              <span className="text-xs text-[#6B7280] tabular-nums">{sessions.length}</span>
            </div>

            {sessionsLoading && sessions.length === 0 ? (
              <div className="space-y-2">
                {[0, 1].map((i) => (
                  <div key={i} className="h-12 animate-pulse bg-[#F3F4F6]" />
                ))}
              </div>
            ) : sessionsError ? (
              <p role="alert" className="text-xs text-[#991B1B]">
                {sessionsError}
              </p>
            ) : sessions.length === 0 ? (
              <p className="text-xs leading-5 text-[#6B7280]">
                No saved {agentLabel} chats for{' '}
                <span className="font-mono text-[#4B5563]">{selectedProject}</span> yet.
              </p>
            ) : (
              <ul className="space-y-1">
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
                        className={`min-h-[48px] min-w-0 flex-1 px-3 py-2 text-left transition-colors disabled:opacity-60 ${
                          active
                            ? 'bg-[#F7F7F8] text-[#1F2937]'
                            : 'text-[#4B5563] hover:bg-[#F7F7F8] hover:text-[#1F2937]'
                        }`}
                      >
                        <div className="truncate text-sm font-medium">{session.title}</div>
                        <div className="mt-0.5 text-xs text-[#6B7280] tabular-nums">
                          {session.messageCount} msgs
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
                        className="min-h-[48px] shrink-0 border border-transparent px-2 text-xs font-medium text-[#D91E2A] hover:border-[#D91E2A] disabled:opacity-40"
                      >
                        Delete
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          {/* Main Thread + Optional Files Drawer */}
          <div className="flex min-w-0 flex-col gap-5">
            {showFiles && (
              <div className="border border-[#E5E7EB] bg-[#F7F7F8] p-4">
                <div className="flex items-center justify-between gap-4 pb-3">
                  <h3 className="text-sm font-semibold text-[#1F2937]">
                    Files in <span className="font-mono">{selectedProject}</span>
                  </h3>
                  <button
                    type="button"
                    onClick={() => void loadFiles(selectedProject)}
                    disabled={filesLoading}
                    className="inline-flex min-h-[48px] items-center gap-2 border border-[#D1D5DB] bg-white px-3 text-xs font-medium text-[#1F2937] hover:bg-[#F7F7F8]"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${filesLoading ? 'animate-spin' : ''}`} />
                    Refresh
                  </button>
                </div>

                {filesError ? (
                  <p className="text-xs text-[#991B1B]">{filesError}</p>
                ) : files.length === 0 ? (
                  <p className="text-xs text-[#4B5563]">Folder is currently empty.</p>
                ) : (
                  <ul className="max-h-48 divide-y divide-[#E5E7EB] overflow-y-auto border border-[#E5E7EB] bg-white text-xs">
                    {files.map((file) => (
                      <li
                        key={file.path}
                        className="flex items-center justify-between gap-4 px-3 py-2 font-mono"
                      >
                        <span className="truncate text-[#1F2937]">
                          {file.type === 'dir' ? `${file.path}/` : file.path}
                        </span>
                        <span className="shrink-0 text-[#6B7280] tabular-nums">
                          {file.type === 'dir' ? 'dir' : formatBytes(file.size)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Transcript */}
            <div className="flex-1 overflow-y-auto border border-[#E5E7EB] bg-white p-5 sm:p-6">
              {sessionLoading ? (
                <div className="space-y-4" aria-busy="true">
                  <div className="h-12 w-2/3 animate-pulse bg-[#F3F4F6]" />
                  <div className="h-20 w-5/6 animate-pulse bg-[#F3F4F6]" />
                </div>
              ) : !activeSession || activeSession.messages.length === 0 ? (
                <div className="flex h-full min-h-[240px] flex-col items-center justify-center text-center">
                  <h2 className="text-base font-semibold text-[#1F2937]">
                    {agentLabel} in <span className="font-mono">{selectedProject}</span>
                  </h2>
                  <p className="mt-2 max-w-md text-sm leading-6 text-[#4B5563]">
                    {selectedAgent === 'agy'
                      ? 'Runs agy -p in a pseudo-terminal with stream-json and keeps one conversation across messages via --conversation. Connect Google and configure permissions in Settings.'
                      : 'Runs against opencode serve inside redline-sandbox with live SSE streaming. Add your provider API key in Settings.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-6">
                  {activeSession.agent === 'agy' && activeSession.agentSessionId && (
                    <p className="border-b border-[#E5E7EB] pb-3 font-mono text-xs text-[#6B7280]">
                      Conversation ID: {activeSession.agentSessionId}
                    </p>
                  )}

                  {activeSession.messages.map((message) => (
                    <article
                      key={message.id}
                      className={
                        message.role === 'user'
                          ? 'ml-auto max-w-[85%] border border-[#E5E7EB] bg-[#F7F7F8] px-4 py-3'
                          : 'max-w-[92%] border-b border-[#E5E7EB] pb-5'
                      }
                    >
                      <div className="flex items-center gap-2 text-xs text-[#6B7280]">
                        <span className="font-medium text-[#1F2937]">
                          {message.role === 'user' ? 'You' : AGENT_LABELS[activeSession.agent]}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">{formatRelativeDate(message.createdAt)}</span>
                        {message.status === 'streaming' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-[#D91E2A]">Streaming</span>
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
                        <ul className="mt-3 space-y-1 border border-[#E5E7EB] bg-[#F7F7F8] px-3 py-2 text-xs font-mono text-[#4B5563]">
                          {message.tools.map((tool) => (
                            <li key={tool.id} className="flex items-center justify-between gap-3">
                              <span className="truncate">
                                {tool.tool}
                                {tool.title ? ` — ${tool.title}` : ''}
                              </span>
                              <span className="shrink-0 text-[#1F2937]">{tool.status}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-[#1F2937]">
                        {message.text ||
                          (message.status === 'streaming' ? streamStatus || 'Waiting for reply...' : '')}
                      </div>

                      {message.error && (
                        <p
                          role="alert"
                          className="mt-3 border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-3 py-2 text-xs text-[#991B1B]"
                        >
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
              <p
                role="alert"
                className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]"
              >
                {chatError}
              </p>
            )}

            <LiveVoiceBar
              project={selectedProject}
              agent={selectedAgent}
              disabled={Boolean(sandboxError) || !selectedProject}
              onRunTask={dispatchPromptText}
              onUnauthorized={onUnauthorized}
            />

            {/* Composer */}
            <form onSubmit={handleSendPrompt} className="space-y-3">
              <label htmlFor="chat-composer" className="sr-only">
                Message {agentLabel}
              </label>
              <textarea
                id="chat-composer"
                rows={3}
                value={promptText}
                onChange={(event) => setPromptText(event.target.value)}
                onKeyDown={handleComposerKeyDown}
                disabled={streaming || creatingSession}
                placeholder={`Ask ${agentLabel} to work in ${selectedProject}...`}
                className="w-full resize-y border border-[#D1D5DB] bg-white px-4 py-3 text-base text-[#1F2937] placeholder:text-[#6B7280] focus:border-[#D91E2A] focus:outline-none disabled:bg-[#F7F7F8]"
              />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-[#6B7280]">
                  {streamStatus || `${agentLabel} · Enter to send · Shift+Enter for newline`}
                </p>

                {streaming ? (
                  <button
                    type="button"
                    onClick={() => void handleStop()}
                    className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#D91E2A] bg-white px-6 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5"
                  >
                    <Square className="h-4 w-4" />
                    Stop
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!promptText.trim() || creatingSession}
                    className="min-h-[48px] whitespace-nowrap bg-[#D91E2A] px-6 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    Send
                  </button>
                )}
              </div>
            </form>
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
