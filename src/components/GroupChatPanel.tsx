import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Plus, Square, Trash2, UsersRound } from 'lucide-react';
import { apiRequest, formatRelativeDate } from '../lib/api';
import type {
  ApiError,
  GroupMessage,
  GroupSessionDetail,
  GroupSessionSummary,
  NavSection,
} from '../shared/types';
import { ConfirmDialog } from './ConfirmDialog';

interface GroupChatPanelProps {
  project: string;
  agySignedIn?: boolean;
  onNavigate: (section: NavSection) => void;
  onUnauthorized: () => void;
  onRunningChange?: (running: boolean) => void;
}

const DEFAULT_TURN_LIMIT = 6;
const MAX_TURN_LIMIT = 20;

const STATUS_LABELS: Record<GroupSessionDetail['status'], string> = {
  idle: 'Ready',
  running: 'Running',
  paused: 'Paused for moderator',
  stopped: 'Stopped',
  completed: 'Completed',
  error: 'Stopped on error',
};

function speakerLabel(message: GroupMessage): string {
  if (message.speaker === 'user') {
    return message.role === 'topic' ? 'You (topic)' : 'You (moderator)';
  }
  return message.speaker === 'opencode' ? 'OpenCode' : 'Antigravity';
}

export function GroupChatPanel({
  project,
  agySignedIn = true,
  onNavigate,
  onUnauthorized,
  onRunningChange,
}: GroupChatPanelProps) {
  const [sessions, setSessions] = useState<GroupSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [maxTurns, setMaxTurns] = useState(MAX_TURN_LIMIT);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<GroupSessionDetail | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);

  // New discussion form state
  const [topic, setTopic] = useState('');
  const [turnLimit, setTurnLimit] = useState(DEFAULT_TURN_LIMIT);
  const [moderatorMode, setModeratorMode] = useState(true);
  const [allowEditing, setAllowEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Live run / moderator state
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [moderatorDraft, setModeratorDraft] = useState('');

  // Delete confirmation state
  const [deleteTarget, setDeleteTarget] = useState<GroupSessionSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const streamAbortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    onRunningChange?.(running);
  }, [running, onRunningChange]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeSession?.messages.length, activeSession?.messages[activeSession.messages.length - 1]?.text]);

  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort();
    };
  }, []);

  const loadSessions = useCallback(
    async (proj: string, preferredId?: string | null) => {
      if (!proj) {
        setSessions([]);
        setActiveSessionId(null);
        setActiveSession(null);
        return;
      }
      setSessionsLoading(true);
      setSessionsError(null);
      try {
        const res = await apiRequest<{
          sessions: GroupSessionSummary[];
          defaults?: { turnLimit: number; maxTurns: number };
        }>(`/api/group/sessions?project=${encodeURIComponent(proj)}`);
        if (res.defaults?.maxTurns && res.defaults.maxTurns > 0) {
          setMaxTurns(res.defaults.maxTurns);
        }
        setSessions(res.sessions);
        setActiveSessionId((prev) => {
          if (preferredId && res.sessions.some((s) => s.id === preferredId)) return preferredId;
          if (prev && res.sessions.some((s) => s.id === prev)) return prev;
          return res.sessions[0]?.id ?? null;
        });
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setSessionsError(apiErr.error || 'Could not load group discussions.');
      } finally {
        setSessionsLoading(false);
      }
    },
    [onUnauthorized]
  );

  useEffect(() => {
    setActiveSessionId(null);
    setActiveSession(null);
    setRunError(null);
    setFormError(null);
    void loadSessions(project);
  }, [project, loadSessions]);

  const loadSessionDetail = useCallback(
    async (id: string) => {
      setSessionLoading(true);
      setRunError(null);
      try {
        const res = await apiRequest<{ session: GroupSessionDetail }>(
          `/api/group/sessions/${encodeURIComponent(id)}`
        );
        setActiveSession(res.session);
        if (res.session.lastError) {
          setRunError(res.session.lastError);
        }
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setRunError(apiErr.error || 'Could not open group discussion.');
      } finally {
        setSessionLoading(false);
      }
    },
    [onUnauthorized]
  );

  useEffect(() => {
    if (!activeSessionId) {
      setActiveSession(null);
      return;
    }
    if (running && activeSession?.id === activeSessionId) {
      return;
    }
    void loadSessionDetail(activeSessionId);
  }, [activeSessionId, loadSessionDetail, running, activeSession?.id]);

  const runDiscussionStep = useCallback(
    async (sessionId: string, moderatorMessage?: string) => {
      streamAbortRef.current?.abort();
      const abortController = new AbortController();
      streamAbortRef.current = abortController;

      setRunning(true);
      setRunError(null);

      try {
        const response = await fetch(`/api/group/sessions/${encodeURIComponent(sessionId)}/step`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'X-Requested-With': 'Redline',
          },
          body: JSON.stringify({
            moderatorMessage: moderatorMessage?.trim() || undefined,
          }),
          signal: abortController.signal,
        });

        if (response.status === 401) {
          onUnauthorized();
          return;
        }

        if (!response.ok || !response.body) {
          const errData = (await response.json().catch(() => null)) as { error?: string } | null;
          setRunError(errData?.error || `Could not start discussion (HTTP ${response.status}).`);
          return;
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

            if (eventName === 'message' && payload.message) {
              const newMsg = payload.message as GroupMessage;
              setActiveSession((prev) =>
                prev && prev.id === sessionId
                  ? { ...prev, messages: [...prev.messages, newMsg] }
                  : prev
              );
            } else if (eventName === 'status') {
              const nextStatus = payload.status as GroupSessionDetail['status'];
              setActiveSession((prev) =>
                prev && prev.id === sessionId ? { ...prev, status: nextStatus, lastError: null } : prev
              );
            } else if (eventName === 'turn_start' && payload.message) {
              const msg = payload.message as GroupMessage;
              setActiveSession((prev) =>
                prev && prev.id === sessionId
                  ? { ...prev, status: 'running', messages: [...prev.messages, msg] }
                  : prev
              );
            } else if (eventName === 'turn_meta') {
              const msgId = typeof payload.messageId === 'string' ? payload.messageId : '';
              const branch = typeof payload.worktreeBranch === 'string' ? payload.worktreeBranch : null;
              if (msgId && branch) {
                setActiveSession((prev) =>
                  prev && prev.id === sessionId
                    ? {
                        ...prev,
                        messages: prev.messages.map((m) =>
                          m.id === msgId ? { ...m, worktreeBranch: branch } : m
                        ),
                      }
                    : prev
                );
              }
            } else if (eventName === 'delta') {
              const msgId = typeof payload.messageId === 'string' ? payload.messageId : '';
              const chunk = typeof payload.text === 'string' ? payload.text : '';
              if (msgId && chunk) {
                setActiveSession((prev) =>
                  prev && prev.id === sessionId
                    ? {
                        ...prev,
                        messages: prev.messages.map((m) =>
                          m.id === msgId ? { ...m, text: m.text + chunk } : m
                        ),
                      }
                    : prev
                );
              }
            } else if (eventName === 'turn_end' && payload.message) {
              const updated = payload.message as GroupMessage;
              setActiveSession((prev) =>
                prev && prev.id === sessionId
                  ? {
                      ...prev,
                      messages: prev.messages.map((m) => (m.id === updated.id ? updated : m)),
                    }
                  : prev
              );
            } else if (eventName === 'paused') {
              const completed = Number(payload.turnsCompleted);
              setActiveSession((prev) =>
                prev && prev.id === sessionId
                  ? {
                      ...prev,
                      status: 'paused',
                      turnsCompleted: Number.isFinite(completed) ? completed : prev.turnsCompleted,
                    }
                  : prev
              );
            } else if (eventName === 'stopped') {
              const completed = Number(payload.turnsCompleted);
              setActiveSession((prev) =>
                prev && prev.id === sessionId
                  ? {
                      ...prev,
                      status: 'stopped',
                      turnsCompleted: Number.isFinite(completed) ? completed : prev.turnsCompleted,
                    }
                  : prev
              );
            } else if (eventName === 'completed') {
              const completed = Number(payload.turnsCompleted);
              setActiveSession((prev) =>
                prev && prev.id === sessionId
                  ? {
                      ...prev,
                      status: 'completed',
                      turnsCompleted: Number.isFinite(completed) ? completed : prev.turnsCompleted,
                    }
                  : prev
              );
            } else if (eventName === 'error') {
              const errMsg =
                typeof payload.message === 'string' && payload.message
                  ? payload.message
                  : 'Group discussion stopped because an agent failed.';
              setRunError(errMsg);
              setActiveSession((prev) =>
                prev && prev.id === sessionId
                  ? { ...prev, status: 'error', lastError: errMsg }
                  : prev
              );
            }
          }
        }
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setRunError(err instanceof Error ? err.message : 'Lost connection to group discussion stream.');
        }
      } finally {
        if (streamAbortRef.current === abortController) {
          streamAbortRef.current = null;
        }
        setRunning(false);
        void loadSessions(project, sessionId);
      }
    },
    [loadSessions, onUnauthorized, project]
  );

  const handleCreateAndStart = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTopic = topic.trim();
    if (!project) {
      setFormError('Select a project first.');
      return;
    }
    if (!trimmedTopic) {
      setFormError('Enter a topic for OpenCode and Antigravity to discuss.');
      return;
    }
    if (!agySignedIn) {
      setFormError('Google Antigravity is not connected. Connect Google in Settings first.');
      return;
    }

    const clampedLimit = Math.max(1, Math.min(maxTurns, Math.floor(Number(turnLimit) || DEFAULT_TURN_LIMIT)));
    setCreating(true);
    setFormError(null);
    setRunError(null);

    try {
      const res = await apiRequest<{ session: GroupSessionDetail }>('/api/group/sessions', {
        method: 'POST',
        body: {
          project,
          topic: trimmedTopic,
          turnLimit: clampedLimit,
          moderatorMode,
          allowEditing,
        },
      });
      setTopic('');
      setActiveSession(res.session);
      setActiveSessionId(res.session.id);
      await loadSessions(project, res.session.id);
      void runDiscussionStep(res.session.id);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setFormError(apiErr.error || 'Could not start group discussion.');
    } finally {
      setCreating(false);
    }
  };

  const handleStop = async () => {
    if (!activeSession) return;
    streamAbortRef.current?.abort();
    try {
      await apiRequest(`/api/group/sessions/${encodeURIComponent(activeSession.id)}/stop`, {
        method: 'POST',
      });
      setActiveSession((prev) => (prev ? { ...prev, status: 'stopped' } : prev));
      void loadSessions(project, activeSession.id);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setRunError(apiErr.error || 'Could not stop discussion.');
    } finally {
      setRunning(false);
    }
  };

  const handleContinue = (withMessage: boolean) => {
    if (!activeSession || running) return;
    const msg = withMessage ? moderatorDraft.trim() : '';
    if (withMessage && !msg) return;
    setModeratorDraft('');
    void runDiscussionStep(activeSession.id, msg || undefined);
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await apiRequest(`/api/group/sessions/${encodeURIComponent(deleteTarget.id)}`, {
        method: 'DELETE',
      });
      const deletedId = deleteTarget.id;
      setDeleteTarget(null);
      if (activeSessionId === deletedId) {
        setActiveSessionId(null);
        setActiveSession(null);
        setRunError(null);
      }
      await loadSessions(project);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setDeleteError(apiErr.error || 'Could not delete discussion.');
    } finally {
      setDeleting(false);
    }
  };

  const canContinue =
    activeSession &&
    !running &&
    activeSession.turnsCompleted < activeSession.turnLimit &&
    (activeSession.status === 'paused' ||
      activeSession.status === 'stopped' ||
      activeSession.status === 'idle' ||
      activeSession.status === 'error');

  const startNewTopic = () => {
    setActiveSessionId(null);
    setActiveSession(null);
    setRunError(null);
    setFormError(null);
  };

  return (
    <div className="grid flex-1 grid-cols-1 gap-5 lg:grid-cols-[264px_minmax(0,1fr)]">
      {/* Saved Group Discussions Sidebar */}
      <aside aria-label="Group discussions" className="card p-4 lg:self-start">
        <div className="flex items-center justify-between pb-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[#1B1E24]">
            <UsersRound className="h-4 w-4 text-[#5C6370]" aria-hidden="true" />
            Group history
          </h2>
          <span className="badge tabular-nums">{sessions.length}</span>
        </div>

        <button
          type="button"
          disabled={running}
          onClick={startNewTopic}
          className="btn btn-secondary mb-4 w-full justify-start"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          New group topic
        </button>

        {sessionsLoading && sessions.length === 0 ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1].map((i) => (
              <div key={i} className="h-14 animate-pulse rounded-lg bg-[#F5F3EE]" />
            ))}
          </div>
        ) : sessionsError ? (
          <p role="alert" className="text-xs text-[#B91C1C]">
            {sessionsError}
          </p>
        ) : sessions.length === 0 ? (
          <p className="text-xs leading-5 text-[#5C6370]">
            No group discussions for <span className="font-mono text-[#1B1E24]">{project}</span> yet.
          </p>
        ) : (
          <ul className="max-h-[420px] space-y-1 overflow-y-auto pr-0.5">
            {sessions.map((item) => {
              const selected = item.id === activeSessionId;
              return (
                <li key={item.id} className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={running && !selected}
                    onClick={() => {
                      setActiveSessionId(item.id);
                      setFormError(null);
                    }}
                    className={`min-h-[48px] min-w-0 flex-1 rounded-lg px-3 py-2 text-left transition-colors disabled:opacity-50 ${
                      selected
                        ? 'bg-[#1B1E24] text-white'
                        : 'hover:bg-[#F5F3EE]'
                    }`}
                  >
                    <p
                      className={`line-clamp-1 text-sm font-medium ${
                        selected ? 'text-white' : 'text-[#1B1E24]'
                      }`}
                    >
                      {item.topic}
                    </p>
                    <p
                      className={`mt-0.5 text-xs tabular-nums ${
                        selected ? 'text-[#C7C9D0]' : 'text-[#5C6370]'
                      }`}
                    >
                      Turn {item.turnsCompleted}/{item.turnLimit} · {STATUS_LABELS[item.status]}
                    </p>
                    <p
                      className={`mt-0.5 text-[11px] ${
                        selected ? 'text-[#C7C9D0]' : 'text-[#5C6370]'
                      }`}
                    >
                      {formatRelativeDate(item.updatedAt)}
                    </p>
                  </button>
                  <button
                    type="button"
                    disabled={running && selected}
                    aria-label={`Delete group discussion ${item.topic}`}
                    onClick={() => {
                      setDeleteError(null);
                      setDeleteTarget(item);
                    }}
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

      {/* Main Group Discussion Pane */}
      <section className="card flex min-h-[560px] min-w-0 flex-col p-5 sm:p-6">
        {!activeSessionId ? (
          <form onSubmit={handleCreateAndStart} className="max-w-2xl space-y-6">
            <div>
              <p className="eyebrow">New discussion</p>
              <h2 className="mt-1 text-xl font-semibold tracking-[-0.02em] text-[#1B1E24]">
                Start a group discussion
              </h2>
              <p className="mt-2 text-sm leading-6 text-[#525866]">
                OpenCode and Antigravity reply in turn on <span className="font-mono text-[#1B1E24]">{project}</span>.
                Each agent receives the topic plus every new reply from the other agent and your moderator notes.
              </p>
            </div>

            <div>
              <label htmlFor="group-topic" className="label">
                Topic
              </label>
              <textarea
                id="group-topic"
                rows={4}
                value={topic}
                onChange={(event) => setTopic(event.target.value)}
                placeholder="Describe the design question, bug, or architecture decision for both agents to work through."
                className="field mt-2"
              />
            </div>

            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <div>
                <label htmlFor="group-turn-limit" className="label">
                  Turn limit <span className="font-normal text-[#5C6370]">(max {maxTurns})</span>
                </label>
                <input
                  id="group-turn-limit"
                  type="number"
                  min={1}
                  max={maxTurns}
                  value={turnLimit}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (Number.isFinite(parsed)) {
                      setTurnLimit(Math.max(1, Math.min(maxTurns, Math.floor(parsed))));
                    }
                  }}
                  className="field mt-2 tabular-nums"
                />
                <p className="mt-2 text-xs leading-5 text-[#5C6370]">Default is 6 turns (3 rounds of both agents).</p>
              </div>
            </div>

            <div className="space-y-3 border-t border-[#E3E0D8] pt-5">
              <label className="card-subtle flex min-h-[48px] cursor-pointer items-start gap-3 p-4">
                <input
                  type="checkbox"
                  checked={moderatorMode}
                  onChange={(event) => setModeratorMode(event.target.checked)}
                  className="mt-0.5 h-5 w-5 shrink-0 accent-[#D91E2A]"
                />
                <span>
                  <span className="block text-sm font-medium text-[#1B1E24]">Moderator mode</span>
                  <span className="mt-0.5 block text-xs leading-5 text-[#525866]">
                    Pause after each round (every 2 agent turns) so you can add a message before continuing.
                  </span>
                </span>
              </label>

              <label className="card-subtle flex min-h-[48px] cursor-pointer items-start gap-3 p-4">
                <input
                  type="checkbox"
                  checked={allowEditing}
                  onChange={(event) => setAllowEditing(event.target.checked)}
                  className="mt-0.5 h-5 w-5 shrink-0 accent-[#D91E2A]"
                />
                <span>
                  <span className="block text-sm font-medium text-[#1B1E24]">
                    Allow file editing in separate worktrees
                  </span>
                  <span className="mt-0.5 block text-xs leading-5 text-[#525866]">
                    Off by default (strictly read-only). When enabled, Redline prepares git and an initial snapshot if
                    needed, then keeps OpenCode on <span className="font-mono text-[#1B1E24]">agent/opencode</span> and
                    Antigravity on <span className="font-mono text-[#1B1E24]">agent/agy</span>. They never edit the same
                    worktree.
                  </span>
                </span>
              </label>
            </div>

            {formError && (
              <p role="alert" className="alert-error">
                {formError}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={creating || running || !agySignedIn}
                className="btn btn-primary"
              >
                {creating ? 'Starting discussion...' : 'Start discussion'}
              </button>
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="btn btn-secondary"
              >
                Check agent logins
              </button>
            </div>
          </form>
        ) : sessionLoading && !activeSession ? (
          <div className="space-y-4" aria-busy="true">
            <div className="h-16 w-2/3 animate-pulse rounded-lg bg-[#F5F3EE]" />
            <div className="h-28 w-full animate-pulse rounded-lg bg-[#F5F3EE]" />
            <div className="h-28 w-full animate-pulse rounded-lg bg-[#F5F3EE]" />
          </div>
        ) : !activeSession ? (
          <div className="card-subtle p-6 text-sm text-[#525866]">
            Select a group discussion or start a new topic.
          </div>
        ) : (
          <div className="flex flex-1 flex-col">
            {/* Active Discussion Header */}
            <div className="flex flex-col gap-3 border-b border-[#E3E0D8] pb-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <p className="eyebrow tabular-nums">
                  Turn {activeSession.turnsCompleted} / {activeSession.turnLimit} · {STATUS_LABELS[activeSession.status]}
                </p>
                <h2 className="mt-1.5 break-words text-xl font-semibold tracking-[-0.02em] text-[#1B1E24]">
                  {activeSession.topic}
                </h2>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <span className="badge">
                    {activeSession.allowEditing ? 'Editing · separate worktrees' : 'Read-only'}
                  </span>
                  {activeSession.moderatorMode && <span className="badge">Moderator pause on</span>}
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {running && (
                  <button
                    type="button"
                    onClick={() => void handleStop()}
                    className="btn btn-danger"
                  >
                    <Square className="h-4 w-4" aria-hidden="true" />
                    Stop discussion
                  </button>
                )}
              </div>
            </div>

            {/* Messages Feed */}
            <div className="flex-1 space-y-3 overflow-y-auto py-5">
              {activeSession.messages.map((message) => {
                const isUser = message.speaker === 'user';
                const isOpenCode = message.speaker === 'opencode';
                const stripeClass = isUser
                  ? 'bg-[#1B1E24]'
                  : isOpenCode
                    ? 'bg-[#D91E2A]'
                    : 'bg-[#B45309]';

                return (
                  <article
                    key={message.id}
                    className="relative overflow-hidden rounded-xl border border-[#E3E0D8] bg-[#FCFBF8] px-4 py-3.5 pl-5"
                  >
                    <span
                      aria-hidden="true"
                      className={`absolute inset-y-0 left-0 w-1 ${stripeClass}`}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-[#1B1E24]">
                        {speakerLabel(message)}
                        {message.turnNumber ? ` · Turn ${message.turnNumber}` : ''}
                      </span>
                      <span className="font-mono text-[#5C6370]">
                        {message.worktreeBranch ? `branch: ${message.worktreeBranch}` : ''}
                        {message.status === 'streaming'
                          ? ' · Replying...'
                          : message.status === 'stopped'
                            ? ' · Stopped'
                            : message.status === 'error'
                              ? ' · Failed'
                              : ''}
                      </span>
                    </div>

                    {message.text ? (
                      <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-7 text-[#1B1E24]">
                        {message.text}
                      </div>
                    ) : message.status === 'streaming' ? (
                      <p className="mt-2 flex items-center gap-2 text-sm text-[#5C6370]">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#D91E2A]" aria-hidden="true" />
                        Waiting for reply...
                      </p>
                    ) : null}

                    {message.error && (
                      <p role="alert" className="alert-error mt-3 text-xs">
                        {message.error}
                      </p>
                    )}
                  </article>
                );
              })}
              <div ref={messagesEndRef} />
            </div>

            {/* Error Banner */}
            {runError && (
              <div role="alert" className="alert-error mb-4">
                <p className="font-semibold">Discussion halted</p>
                <p className="mt-1">{runError}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => onNavigate('settings')}
                    className="btn btn-secondary min-h-[44px] px-4"
                  >
                    Open Settings
                  </button>
                </div>
              </div>
            )}

            {/* Moderator Pause / Resume Composer */}
            {canContinue && (
              <div className="card-subtle p-4">
                <label htmlFor="moderator-input" className="label">
                  {activeSession.status === 'paused'
                    ? 'Round complete · add a moderator message (optional)'
                    : 'Add a moderator message before resuming (optional)'}
                </label>
                <textarea
                  id="moderator-input"
                  rows={3}
                  value={moderatorDraft}
                  onChange={(event) => setModeratorDraft(event.target.value)}
                  placeholder="Steer the discussion, resolve a disagreement, or leave blank to continue."
                  className="field mt-2"
                />
                <div className="mt-3 flex flex-wrap gap-3">
                  {moderatorDraft.trim() ? (
                    <button
                      type="button"
                      onClick={() => handleContinue(true)}
                      className="btn btn-primary"
                    >
                      Send and continue
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleContinue(false)}
                      className="btn btn-primary"
                    >
                      Continue discussion
                    </button>
                  )}
                  <button type="button" onClick={startNewTopic} className="btn btn-secondary">
                    New topic
                  </button>
                </div>
              </div>
            )}

            {activeSession.status === 'completed' && !running && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E3E0D8] pt-4">
                <p className="text-sm text-[#525866]">
                  Reached the turn limit ({activeSession.turnsCompleted} / {activeSession.turnLimit}).
                </p>
                <button type="button" onClick={startNewTopic} className="btn btn-primary">
                  New topic
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete group discussion?"
        description={
          deleteTarget
            ? `This removes "${deleteTarget.topic}" and all saved turns from Redline history.`
            : ''
        }
        confirmLabel="Delete discussion"
        busy={deleting}
        error={deleteError}
        onCancel={() => {
          if (!deleting) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={() => void handleDeleteConfirm()}
      />
    </div>
  );
}
