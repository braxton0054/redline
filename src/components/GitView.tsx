import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  GitBranch,
  GitMerge,
  RefreshCw,
  Square,
  X,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import type {
  AgentKind,
  ApiError,
  GitDiffResponse,
  GitStatusResponse,
  GitWorktreeEntry,
  NavSection,
  ProjectEntry,
  WorktreeTarget,
} from '../shared/types';
import { ConfirmDialog } from './ConfirmDialog';

interface GitViewProps {
  projects: ProjectEntry[];
  selectedProject: string;
  onSelectProject: (project: string) => void;
  onProjectCloned: (projectName: string) => Promise<void> | void;
  onNavigate: (section: NavSection) => void;
  onUnauthorized: () => void;
}

const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const BRANCH_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;

function suggestFolderName(repoInput: string): string {
  const trimmed = repoInput.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!trimmed) return '';
  const parts = trimmed.split('/');
  const last = parts[parts.length - 1] || '';
  return last
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 63);
}

function getOtherAgent(target: WorktreeTarget): AgentKind {
  return target === 'agy' ? 'opencode' : 'agy';
}

function agentDisplayName(agent: AgentKind): string {
  return agent === 'agy' ? 'Antigravity' : 'OpenCode';
}

function describeStatusCode(indexStatus: string, workTreeStatus: string, isConflict: boolean, isUntracked: boolean): string {
  if (isConflict) return 'Conflict';
  if (isUntracked) return 'Untracked';
  const combined = `${indexStatus}${workTreeStatus}`.trim();
  if (combined === 'M') return 'Modified';
  if (combined === 'A') return 'Added';
  if (combined === 'D') return 'Deleted';
  if (combined === 'R') return 'Renamed';
  return combined || 'Changed';
}

export function GitView({
  projects,
  selectedProject,
  onSelectProject,
  onProjectCloned,
  onNavigate,
  onUnauthorized,
}: GitViewProps) {
  const [activeWorktree, setActiveWorktree] = useState<WorktreeTarget>('main');
  const [gitStatus, setGitStatus] = useState<GitStatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Diff viewer state
  const [diffData, setDiffData] = useState<GitDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffTargetBranch, setDiffTargetBranch] = useState<string>('');

  // Commit state
  const [commitMessage, setCommitMessage] = useState('');

  // Branch & merge state
  const [newBranchName, setNewBranchName] = useState('');
  const [mergeBranch, setMergeBranch] = useState('');

  // Abort merge confirmation dialog
  const [confirmAbortOpen, setConfirmAbortOpen] = useState(false);
  const [abortingMerge, setAbortingMerge] = useState(false);
  const [abortError, setAbortError] = useState<string | null>(null);

  // Clone repository dialog
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneUrl, setCloneUrl] = useState('');
  const [cloneFolder, setCloneFolder] = useState('');
  const [cloneFolderTouched, setCloneFolderTouched] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const cloneTitleId = useId();

  // Review stream state
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewStreaming, setReviewStreaming] = useState(false);
  const [reviewReviewer, setReviewReviewer] = useState<AgentKind | null>(null);
  const [reviewBaseBranch, setReviewBaseBranch] = useState<string | null>(null);
  const [reviewTargetBranch, setReviewTargetBranch] = useState<string | null>(null);
  const [reviewText, setReviewText] = useState('');
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewDone, setReviewDone] = useState(false);
  const reviewAbortRef = useRef<AbortController | null>(null);

  const loadGitStatus = useCallback(
    async (project: string, worktree: WorktreeTarget) => {
      if (!project) {
        setGitStatus(null);
        setStatusError(null);
        return;
      }
      setStatusLoading(true);
      setStatusError(null);
      try {
        const res = await apiRequest<GitStatusResponse>(
          `/api/git/${encodeURIComponent(project)}/status?worktree=${encodeURIComponent(worktree)}`
        );
        setGitStatus(res);
        if (res.branches.length > 0) {
          setMergeBranch((prev) => {
            if (prev && res.branches.some((b) => b.name === prev && b.name !== res.branch)) {
              return prev;
            }
            const firstOther = res.branches.find((b) => b.name !== res.branch);
            return firstOther ? firstOther.name : '';
          });
        } else {
          setMergeBranch('');
        }
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setGitStatus(null);
        setStatusError(apiErr.error || 'Could not load git status.');
      } finally {
        setStatusLoading(false);
      }
    },
    [onUnauthorized]
  );

  const loadDiff = useCallback(
    async (project: string, worktree: WorktreeTarget, targetBranch?: string, baseBranch?: string) => {
      if (!project) {
        setDiffData(null);
        return;
      }
      setDiffLoading(true);
      setDiffError(null);
      try {
        const params = new URLSearchParams({ worktree });
        if (targetBranch) {
          params.set('target', targetBranch);
          if (baseBranch) params.set('base', baseBranch);
        }
        const res = await apiRequest<GitDiffResponse>(
          `/api/git/${encodeURIComponent(project)}/diff?${params.toString()}`
        );
        setDiffData(res);
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setDiffData(null);
        setDiffError(apiErr.error || 'Could not load diff.');
      } finally {
        setDiffLoading(false);
      }
    },
    [onUnauthorized]
  );

  useEffect(() => {
    setActionMessage(null);
    setActionError(null);
    setDiffTargetBranch('');
    setCommitMessage('');
    setReviewOpen(false);
    setReviewText('');
    setReviewError(null);
    setReviewDone(false);
    reviewAbortRef.current?.abort();
    reviewAbortRef.current = null;
    if (selectedProject) {
      void loadGitStatus(selectedProject, activeWorktree);
    } else {
      setGitStatus(null);
      setDiffData(null);
    }
  }, [selectedProject, activeWorktree, loadGitStatus]);

  useEffect(() => {
    if (selectedProject && gitStatus?.isRepo) {
      void loadDiff(
        selectedProject,
        activeWorktree,
        diffTargetBranch || undefined,
        diffTargetBranch ? gitStatus.branch || undefined : undefined
      );
    } else {
      setDiffData(null);
    }
  }, [selectedProject, activeWorktree, gitStatus?.isRepo, gitStatus?.branch, diffTargetBranch, loadDiff]);

  useEffect(() => {
    if (!cloneOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !cloning) {
        setCloneOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cloneOpen, cloning]);

  useEffect(() => {
    return () => {
      reviewAbortRef.current?.abort();
    };
  }, []);

  const currentWorktreeEntry = useMemo<GitWorktreeEntry | null>(() => {
    if (!gitStatus) return null;
    return gitStatus.worktrees.find((w) => w.target === activeWorktree) || null;
  }, [gitStatus, activeWorktree]);

  const mergeableBranches = useMemo(() => {
    if (!gitStatus) return [];
    const mainWt = gitStatus.worktrees.find((w) => w.target === 'main');
    const mainBranch = mainWt?.branch || gitStatus.branch;
    return gitStatus.branches.filter((b) => b.name !== mainBranch);
  }, [gitStatus]);

  const diffLines = useMemo(() => {
    if (!diffData?.diff) return [];
    return diffData.diff.split('\n');
  }, [diffData]);

  function openCloneDialog() {
    setCloneUrl('');
    setCloneFolder('');
    setCloneFolderTouched(false);
    setCloneError(null);
    setCloneOpen(true);
  }

  async function handleCloneRepo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = cloneUrl.trim();
    const folder = cloneFolder.trim();
    if (!url) {
      setCloneError('Enter a GitHub repository URL or owner/repo shorthand.');
      return;
    }
    if (!PROJECT_NAME_PATTERN.test(folder) || folder.includes('..')) {
      setCloneError('Folder name must start with a lowercase letter or number and use only lowercase letters, numbers, dots, underscores, or hyphens.');
      return;
    }
    setCloning(true);
    setCloneError(null);
    try {
      await apiRequest<{ ok: boolean; project: string }>('/api/git/clone', {
        method: 'POST',
        body: { repoUrl: url, name: folder },
      });
      setCloneOpen(false);
      await onProjectCloned(folder);
      onSelectProject(folder);
      setActiveWorktree('main');
      setActionMessage(`Cloned ${url} into /workspace/${folder}.`);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setCloneError(apiErr.error || 'Repository clone failed.');
    } finally {
      setCloning(false);
    }
  }

  async function handleInitRepo() {
    if (!selectedProject) return;
    setActionBusy('init');
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await apiRequest<GitStatusResponse>(
        `/api/git/${encodeURIComponent(selectedProject)}/init`,
        { method: 'POST' }
      );
      setGitStatus(res);
      setActionMessage('Initialized git repository on branch main.');
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Could not initialize git repository.');
    } finally {
      setActionBusy(null);
    }
  }

  async function handleEnsureWorktree(agent: AgentKind) {
    if (!selectedProject) return;
    setActionBusy(`wt-${agent}`);
    setActionError(null);
    setActionMessage(null);
    try {
      await apiRequest(`/api/git/${encodeURIComponent(selectedProject)}/worktree/ensure`, {
        method: 'POST',
        body: { agent },
      });
      setActionMessage(`Worktree ready for ${agentDisplayName(agent)} on branch agent/${agent}.`);
      await loadGitStatus(selectedProject, activeWorktree);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Could not create agent worktree.');
    } finally {
      setActionBusy(null);
    }
  }

  async function handleCommit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedProject) return;
    const message = commitMessage.trim();
    if (!message) {
      setActionError('Enter a commit message.');
      return;
    }
    setActionBusy('commit');
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await apiRequest<{ ok: boolean; output: string; status: GitStatusResponse }>(
        `/api/git/${encodeURIComponent(selectedProject)}/commit`,
        {
          method: 'POST',
          body: { worktree: activeWorktree, message },
        }
      );
      setCommitMessage('');
      setGitStatus(res.status);
      setActionMessage(res.output || 'Changes committed.');
      void loadDiff(
        selectedProject,
        activeWorktree,
        diffTargetBranch || undefined,
        diffTargetBranch ? res.status.branch || undefined : undefined
      );
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Commit failed.');
    } finally {
      setActionBusy(null);
    }
  }

  async function handlePull() {
    if (!selectedProject) return;
    setActionBusy('pull');
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await apiRequest<{ ok: boolean; output: string; status: GitStatusResponse }>(
        `/api/git/${encodeURIComponent(selectedProject)}/pull`,
        {
          method: 'POST',
          body: { worktree: activeWorktree },
        }
      );
      setGitStatus(res.status);
      setActionMessage(res.output || 'Pulled latest changes.');
      void loadDiff(selectedProject, activeWorktree, diffTargetBranch || undefined);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Pull failed.');
      await loadGitStatus(selectedProject, activeWorktree);
    } finally {
      setActionBusy(null);
    }
  }

  async function handlePush() {
    if (!selectedProject) return;
    setActionBusy('push');
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        branch: string;
        output: string;
        status: GitStatusResponse;
      }>(`/api/git/${encodeURIComponent(selectedProject)}/push`, {
        method: 'POST',
        body: { worktree: activeWorktree },
      });
      setGitStatus(res.status);
      setActionMessage(`Pushed ${res.branch} to origin.`);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Push failed.');
    } finally {
      setActionBusy(null);
    }
  }

  async function handleCreateBranch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedProject) return;
    const branch = newBranchName.trim();
    if (!BRANCH_NAME_PATTERN.test(branch) || branch.includes('..')) {
      setActionError('Enter a valid branch name (letters, numbers, dots, hyphens, underscores, or slashes).');
      return;
    }
    setActionBusy('branch-create');
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await apiRequest<{ ok: boolean; branch: string; status: GitStatusResponse }>(
        `/api/git/${encodeURIComponent(selectedProject)}/branch`,
        {
          method: 'POST',
          body: { action: 'create', branch },
        }
      );
      setNewBranchName('');
      setActiveWorktree('main');
      setGitStatus(res.status);
      setActionMessage(`Created and switched to branch ${res.branch}.`);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Could not create branch.');
    } finally {
      setActionBusy(null);
    }
  }

  async function handleCheckoutBranch(branch: string) {
    if (!selectedProject || !branch) return;
    setActionBusy('branch-checkout');
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await apiRequest<{ ok: boolean; branch: string; status: GitStatusResponse }>(
        `/api/git/${encodeURIComponent(selectedProject)}/branch`,
        {
          method: 'POST',
          body: { action: 'checkout', branch },
        }
      );
      setActiveWorktree('main');
      setGitStatus(res.status);
      setActionMessage(`Switched main worktree to ${res.branch}.`);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(apiErr.error || 'Could not switch branch.');
    } finally {
      setActionBusy(null);
    }
  }

  async function handleMergeBranch() {
    if (!selectedProject || !mergeBranch) return;
    setActionBusy('merge');
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await apiRequest<{ ok: boolean; output: string; status: GitStatusResponse }>(
        `/api/git/${encodeURIComponent(selectedProject)}/merge`,
        {
          method: 'POST',
          body: { sourceBranch: mergeBranch },
        }
      );
      setActiveWorktree('main');
      setGitStatus(res.status);
      setActionMessage(res.output || `Merged ${mergeBranch} cleanly.`);
      void loadDiff(selectedProject, 'main');
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setActionError(
        apiErr.status === 409
          ? `Merge conflict while merging ${mergeBranch}. Review conflicted files below or abort the merge.`
          : apiErr.error || 'Merge failed.'
      );
      setActiveWorktree('main');
      await loadGitStatus(selectedProject, 'main');
    } finally {
      setActionBusy(null);
    }
  }

  async function handleConfirmAbortMerge() {
    if (!selectedProject) return;
    setAbortingMerge(true);
    setAbortError(null);
    try {
      const res = await apiRequest<{ ok: boolean; status: GitStatusResponse }>(
        `/api/git/${encodeURIComponent(selectedProject)}/merge/abort`,
        { method: 'POST' }
      );
      setConfirmAbortOpen(false);
      setActiveWorktree('main');
      setGitStatus(res.status);
      setActionError(null);
      setActionMessage('Merge aborted and working tree restored.');
      void loadDiff(selectedProject, 'main');
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setAbortError(apiErr.error || 'Could not abort merge.');
    } finally {
      setAbortingMerge(false);
    }
  }

  async function handleReviewBranch(targetBranch: string, reviewerAgent: AgentKind) {
    if (!selectedProject || !gitStatus) return;
    reviewAbortRef.current?.abort();
    const controller = new AbortController();
    reviewAbortRef.current = controller;

    const mainWt = gitStatus.worktrees.find((w) => w.target === 'main');
    const baseBranch = mainWt?.branch || gitStatus.branch || 'main';

    setReviewOpen(true);
    setReviewStreaming(true);
    setReviewReviewer(reviewerAgent);
    setReviewBaseBranch(baseBranch);
    setReviewTargetBranch(targetBranch);
    setReviewText('');
    setReviewError(null);
    setReviewDone(false);

    try {
      const response = await fetch(
        `/api/git/${encodeURIComponent(selectedProject)}/review`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'X-Requested-With': 'Redline',
          },
          body: JSON.stringify({ targetBranch, baseBranch, reviewerAgent }),
          signal: controller.signal,
        }
      );

      if (response.status === 401) {
        onUnauthorized();
        return;
      }
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => '');
        let message = `Review request failed (HTTP ${response.status}).`;
        try {
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed.error) message = parsed.error;
        } catch {
          // keep default
        }
        setReviewError(message);
        setReviewStreaming(false);
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) continue;
          let payload: Record<string, unknown> = {};
          try {
            payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (eventName === 'delta' && typeof payload.text === 'string') {
            setReviewText((prev) => prev + payload.text);
          } else if (eventName === 'error' && typeof payload.message === 'string') {
            setReviewError(payload.message);
          } else if (eventName === 'done') {
            setReviewDone(true);
          }
        }
      }
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) {
        setReviewError(err instanceof Error ? err.message : 'Review stream disconnected.');
      }
    } finally {
      setReviewStreaming(false);
      if (reviewAbortRef.current === controller) {
        reviewAbortRef.current = null;
      }
    }
  }

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-[-0.03em] text-[#1B1E24] sm:text-[32px]">Git</h1>
          <p className="mt-1 text-sm text-[#525866]">
            Clone repositories, manage separate agent worktrees, run cross-agent reviews, and resolve merge conflicts.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {projects.length > 0 && (
            <select
              aria-label="Select project"
              value={selectedProject}
              onChange={(event) => onSelectProject(event.target.value)}
              className="field w-auto min-w-[200px] font-mono text-sm"
            >
              {projects.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          {selectedProject && (
            <button
              type="button"
              onClick={() => {
                void loadGitStatus(selectedProject, activeWorktree);
                if (gitStatus?.isRepo) {
                  void loadDiff(
                    selectedProject,
                    activeWorktree,
                    diffTargetBranch || undefined,
                    diffTargetBranch ? gitStatus.branch || undefined : undefined
                  );
                }
              }}
              disabled={statusLoading}
              aria-label="Refresh git status"
              className="btn btn-secondary"
            >
              <RefreshCw className={`h-4 w-4 ${statusLoading ? 'animate-spin' : ''}`} />
            </button>
          )}
          <button
            type="button"
            onClick={openCloneDialog}
            className="btn btn-primary"
          >
            Clone repo
          </button>
        </div>
      </div>

      {/* Global action feedback */}
      {actionError && (
        <div role="alert" className="alert-error">
          {actionError}
        </div>
      )}
      {actionMessage && (
        <div className="alert-success">
          {actionMessage}
        </div>
      )}

      {/* No projects */}
      {projects.length === 0 ? (
        <div className="card-subtle p-8 text-center">
          <p className="text-sm font-medium text-[#1B1E24]">No projects in /workspace yet.</p>
          <p className="mt-2 text-sm text-[#525866]">
            Clone a repository from GitHub using the button above, or connect GitHub first in Settings.
          </p>
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="mt-5 min-h-[48px] border border-[#1B1E24] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE]"
          >
            Open Settings
          </button>
        </div>
      ) : statusLoading && !gitStatus ? (
        <div className="space-y-4">
          <div className="h-28 animate-pulse border border-[#E3E0D8] bg-[#F5F3EE]" />
          <div className="h-44 animate-pulse border border-[#E3E0D8] bg-[#F5F3EE]" />
        </div>
      ) : statusError ? (
        <div role="alert" className="alert-error">
          <p className="font-medium">Could not read Git status</p>
          <p className="mt-1">{statusError}</p>
        </div>
      ) : gitStatus && !gitStatus.isRepo ? (
        <div className="card-subtle p-8">
          <h2 className="text-base font-semibold text-[#1B1E24]">
            {selectedProject} is not a git repository yet
          </h2>
          <p className="mt-2 max-w-xl text-sm leading-6 text-[#525866]">
            Initialize Git inside <span className="font-mono text-[#1B1E24]">/workspace/{selectedProject}</span> to enable commits, branches, separate agent worktrees, and branch reviews.
          </p>
          <button
            type="button"
            onClick={() => void handleInitRepo()}
            disabled={actionBusy === 'init'}
            className="mt-5 min-h-[48px] border border-[#1B1E24] bg-[#1B1E24] px-5 text-sm font-medium text-white transition-colors hover:bg-[#17191E] disabled:opacity-50"
          >
            {actionBusy === 'init' ? 'Initializing...' : 'Initialize git repository'}
          </button>
        </div>
      ) : gitStatus ? (
        <div className="space-y-8">
          {/* Merge Conflict Banner */}
          {(gitStatus.hasConflicts || gitStatus.mergeInProgress) && (
            <section
              role="alert"
              aria-label="Merge conflict"
              className="border border-[#D91E2A] bg-[#D91E2A]/5 p-5"
            >
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-[#B91C1C]">
                    <AlertTriangle className="h-5 w-5 shrink-0" />
                    <h2 className="text-base font-semibold">
                      Merge conflict in {activeWorktree} worktree
                    </h2>
                  </div>
                  <p className="text-sm text-[#525866]">
                    {gitStatus.conflicts.length > 0
                      ? 'Resolve these conflicted files before committing, or abort the merge to return to your previous state:'
                      : 'A merge is currently in progress. Finish resolving and commit, or abort the merge:'}
                  </p>
                  {gitStatus.conflicts.length > 0 && (
                    <ul className="space-y-1 pl-1 font-mono text-xs text-[#B91C1C]">
                      {gitStatus.conflicts.map((file) => (
                        <li key={file}>• {file}</li>
                      ))}
                    </ul>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setAbortError(null);
                    setConfirmAbortOpen(true);
                  }}
                  className="btn btn-danger"
                >
                  Abort merge
                </button>
              </div>
            </section>
          )}

          {/* Cross-Agent Review Panel */}
          {reviewOpen && (
            <section aria-label="Branch review" className="border border-[#1B1E24] bg-[#FCFBF8]">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E3E0D8] bg-[#F5F3EE] px-5 py-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#1B1E24]">
                    Read-only review of{' '}
                    <span className="font-mono">{reviewTargetBranch || ''}</span> vs{' '}
                    <span className="font-mono">{reviewBaseBranch || ''}</span>
                  </h2>
                  <p className="text-xs text-[#525866]">
                    Reviewer: {reviewReviewer ? agentDisplayName(reviewReviewer) : 'Agent'}
                    {reviewStreaming
                      ? ' — streaming commentary...'
                      : reviewDone
                        ? ' — complete (no files changed)'
                        : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {reviewStreaming && (
                    <button
                      type="button"
                      onClick={() => {
                        reviewAbortRef.current?.abort();
                        setReviewStreaming(false);
                      }}
                      className="btn btn-danger"
                    >
                      <Square className="h-3.5 w-3.5 fill-current" />
                      Stop
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      reviewAbortRef.current?.abort();
                      setReviewOpen(false);
                    }}
                    aria-label="Close review panel"
                    className="icon-button"
                  >
                    <X className="h-5 w-5" />
                  </button>
                </div>
              </div>
              <div className="p-5">
                {reviewError && (
                  <p role="alert" className="mb-4 alert-error">
                    {reviewError}
                  </p>
                )}
                {reviewText ? (
                  <pre className="max-h-[460px] overflow-auto whitespace-pre-wrap break-words font-sans text-sm leading-6 text-[#1B1E24]">
                    {reviewText}
                  </pre>
                ) : reviewStreaming ? (
                  <p className="text-sm text-[#525866]">Reading branch diff and preparing review notes...</p>
                ) : !reviewError ? (
                  <p className="text-sm text-[#525866]">No review output returned.</p>
                ) : null}
              </div>
            </section>
          )}

          {/* Worktrees */}
          <section aria-label="Agent worktrees" className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[#1B1E24]">Worktrees</h2>
                <p className="mt-1 text-sm text-[#525866]">
                  Each agent works automatically on its own branch inside its own git worktree once the repository has at least one commit.
                </p>
              </div>
              {!gitStatus.hasCommits && (
                <p className="text-xs font-medium text-[#B91C1C]">
                  Create an initial commit before spawning agent worktrees.
                </p>
              )}
            </div>

            <div className="card overflow-x-auto">
              <table className="w-full min-w-[680px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-[#E3E0D8] bg-[#F5F3EE] text-xs font-medium text-[#525866]">
                    <th className="px-4 py-3">Worktree</th>
                    <th className="px-4 py-3">Branch</th>
                    <th className="px-4 py-3">HEAD</th>
                    <th className="px-4 py-3">Changes</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E3E0D8]">
                  {gitStatus.worktrees.map((wt) => {
                    const isSelected = activeWorktree === wt.target;
                    const isAgent = wt.target === 'opencode' || wt.target === 'agy';
                    const reviewer = getOtherAgent(wt.target);
                    return (
                      <tr key={wt.target} className={isSelected ? 'bg-[#F5F3EE]' : 'bg-[#FCFBF8]'}>
                        <td className="px-4 py-3.5">
                          <div className="font-medium text-[#1B1E24]">{wt.label}</div>
                          <div className="mt-0.5 font-mono text-xs text-[#5C6370]">{wt.path}</div>
                        </td>
                        <td className="px-4 py-3.5 font-mono text-xs text-[#1B1E24]">
                          <span className="inline-flex items-center gap-1.5">
                            <GitBranch className="h-3.5 w-3.5 text-[#525866]" />
                            {wt.branch}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 font-mono text-xs text-[#525866] tabular-nums">
                          {wt.headShort || '—'}
                        </td>
                        <td className="px-4 py-3.5 text-xs tabular-nums">
                          {!wt.exists ? (
                            <span className="text-[#5C6370]">Not created</span>
                          ) : wt.conflictCount > 0 ? (
                            <span className="font-medium text-[#B91C1C]">
                              {wt.conflictCount} conflict{wt.conflictCount === 1 ? '' : 's'}
                            </span>
                          ) : wt.dirtyCount > 0 ? (
                            <span className="text-[#1B1E24]">
                              {wt.dirtyCount} uncommitted
                            </span>
                          ) : (
                            <span className="text-[#525866]">Clean</span>
                          )}
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            {wt.exists ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveWorktree(wt.target);
                                    setDiffTargetBranch('');
                                  }}
                                  className={`min-h-[44px] whitespace-nowrap border px-3.5 text-xs font-medium transition-colors ${
                                    isSelected
                                      ? 'border-[#1B1E24] bg-[#1B1E24] text-white'
                                      : 'border-[#8B877E] bg-[#FCFBF8] text-[#1B1E24] hover:bg-[#F5F3EE]'
                                  }`}
                                >
                                  {isSelected ? 'Selected' : 'Select'}
                                </button>
                                {isAgent && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => setDiffTargetBranch(wt.branch)}
                                      className="btn btn-secondary min-h-[44px] px-3 text-xs"
                                    >
                                      Diff branch
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleReviewBranch(wt.branch, reviewer)}
                                      disabled={reviewStreaming}
                                      className="btn btn-secondary"
                                    >
                                      Review ({agentDisplayName(reviewer)})
                                    </button>
                                  </>
                                )}
                              </>
                            ) : isAgent ? (
                              <button
                                type="button"
                                onClick={() => void handleEnsureWorktree(wt.target as AgentKind)}
                                disabled={!gitStatus.hasCommits || actionBusy === `wt-${wt.target}`}
                                className="btn btn-secondary"
                              >
                                {actionBusy === `wt-${wt.target}` ? 'Creating...' : 'Create worktree'}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Actions grid: Commit + Branch/Sync/Merge */}
          <div className="grid grid-cols-1 gap-8 border-t border-[#E3E0D8] pt-8 lg:grid-cols-2">
            {/* Commit form */}
            <section aria-label="Commit changes" className="space-y-4">
              <div>
                <h2 className="text-base font-semibold text-[#1B1E24]">
                  Commit on {currentWorktreeEntry?.label || activeWorktree}
                </h2>
                <p className="mt-1 text-xs text-[#525866]">
                  Branch <span className="font-mono text-[#1B1E24]">{currentWorktreeEntry?.branch || gitStatus.branch || 'HEAD'}</span> — stages all changes and commits.
                </p>
              </div>
              <form onSubmit={handleCommit} className="space-y-3" noValidate>
                <label htmlFor="commit-message-input" className="sr-only">
                  Commit message
                </label>
                <input
                  id="commit-message-input"
                  type="text"
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder="Describe your changes"
                  className="field text-sm"
                />
                <div className="flex flex-wrap gap-3">
                  <button
                    type="submit"
                    disabled={actionBusy !== null || !currentWorktreeEntry?.exists}
                    className="btn btn-primary"
                  >
                    {actionBusy === 'commit' ? 'Committing...' : 'Commit changes'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePull()}
                    disabled={actionBusy !== null || !currentWorktreeEntry?.exists || gitStatus.remotes.length === 0}
                    className="btn btn-secondary"
                  >
                    {actionBusy === 'pull' ? 'Pulling...' : 'Pull'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePush()}
                    disabled={actionBusy !== null || !currentWorktreeEntry?.exists || gitStatus.remotes.length === 0}
                    className="btn btn-secondary"
                  >
                    {actionBusy === 'push' ? 'Pushing...' : 'Push'}
                  </button>
                </div>
                {gitStatus.remotes.length === 0 && (
                  <p className="text-xs text-[#5C6370]">
                    No remote configured yet. Clone from GitHub or add an origin remote to enable Pull and Push.
                  </p>
                )}
              </form>
            </section>

            {/* Branches & Merge */}
            <section aria-label="Branches and merge" className="space-y-5">
              <div>
                <h2 className="text-base font-semibold text-[#1B1E24]">Branches & merge</h2>
                <p className="mt-1 text-xs text-[#525866]">
                  Create or switch branches in the main worktree, or merge an agent branch into main.
                </p>
              </div>

              <form onSubmit={handleCreateBranch} className="flex flex-col gap-3 sm:flex-row" noValidate>
                <label htmlFor="new-branch-input" className="sr-only">
                  New branch name
                </label>
                <input
                  id="new-branch-input"
                  type="text"
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  placeholder="feature/new-branch"
                  autoComplete="off"
                  spellCheck={false}
                  className="field font-mono text-sm"
                />
                <button
                  type="submit"
                  disabled={actionBusy !== null}
                  className="btn btn-secondary"
                >
                  {actionBusy === 'branch-create' ? 'Creating...' : 'Create branch'}
                </button>
              </form>

              {gitStatus.branches.length > 0 && (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                  <label htmlFor="merge-branch-select" className="text-xs font-medium text-[#525866] sm:w-28">
                    Merge into main
                  </label>
                  <select
                    id="merge-branch-select"
                    value={mergeBranch}
                    onChange={(e) => setMergeBranch(e.target.value)}
                    disabled={mergeableBranches.length === 0}
                    className="field font-mono text-sm"
                  >
                    {mergeableBranches.length === 0 ? (
                      <option value="">No other branches yet</option>
                    ) : (
                      mergeableBranches.map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name}
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    onClick={() => void handleMergeBranch()}
                    disabled={actionBusy !== null || !mergeBranch || gitStatus.mergeInProgress}
                    className="inline-flex min-h-[48px] items-center justify-center gap-2 whitespace-nowrap border border-[#1B1E24] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <GitMerge className="h-4 w-4" />
                    {actionBusy === 'merge' ? 'Merging...' : 'Merge'}
                  </button>
                </div>
              )}

              {gitStatus.branches.length > 1 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-[#5C6370]">Checkout in main:</span>
                  {gitStatus.branches
                    .filter((b) => !b.name.startsWith('agent/'))
                    .map((b) => (
                      <button
                        key={b.name}
                        type="button"
                        onClick={() => void handleCheckoutBranch(b.name)}
                        disabled={b.isCurrent || actionBusy !== null}
                        className="btn btn-secondary min-h-[44px] px-3 text-xs"
                      >
                        {b.name}
                      </button>
                    ))}
                </div>
              )}
            </section>
          </div>

          {/* Changed Files Table */}
          <section aria-label="Working tree status" className="space-y-3 border-t border-[#E3E0D8] pt-8">
            <h2 className="text-base font-semibold text-[#1B1E24]">
              Status — {currentWorktreeEntry?.label || activeWorktree} ({gitStatus.files.length})
            </h2>
            {gitStatus.files.length === 0 ? (
              <div className="card-subtle px-5 py-4 text-sm text-[#525866]">
                Working tree is clean. No uncommitted changes.
              </div>
            ) : (
              <div className="card overflow-x-auto">
                <table className="w-full min-w-[460px] border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#E3E0D8] bg-[#F5F3EE] text-xs font-medium text-[#525866]">
                      <th className="px-4 py-3">State</th>
                      <th className="px-4 py-3">File</th>
                      <th className="px-4 py-3 text-right">Code</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E3E0D8]">
                    {gitStatus.files.map((file) => (
                      <tr
                        key={`${file.indexStatus}${file.workTreeStatus}-${file.path}`}
                        className={file.isConflict ? 'bg-[#D91E2A]/5' : 'bg-[#FCFBF8]'}
                      >
                        <td
                          className={`px-4 py-3 text-xs font-medium ${
                            file.isConflict ? 'text-[#B91C1C]' : 'text-[#525866]'
                          }`}
                        >
                          {describeStatusCode(file.indexStatus, file.workTreeStatus, file.isConflict, file.isUntracked)}
                        </td>
                        <td className="px-4 py-3 font-mono text-xs text-[#1B1E24]">{file.path}</td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-[#5C6370]">
                          {`${file.indexStatus}${file.workTreeStatus}`.trim() || '??'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Diff Viewer */}
          <section aria-label="Diff viewer" className="space-y-3 border-t border-[#E3E0D8] pt-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-[#1B1E24]">
                  {diffTargetBranch
                    ? `Branch diff: ${gitStatus.branch || 'main'}...${diffTargetBranch}`
                    : `Working diff: ${currentWorktreeEntry?.label || activeWorktree}`}
                </h2>
                {diffData?.stat && (
                  <p className="mt-1 whitespace-pre-wrap font-mono text-xs text-[#525866]">
                    {diffData.stat}
                  </p>
                )}
              </div>
              {diffTargetBranch && (
                <button
                  type="button"
                  onClick={() => setDiffTargetBranch('')}
                  className="btn btn-secondary min-h-[44px] px-3 text-xs"
                >
                  Show working diff
                </button>
              )}
            </div>

            {diffLoading ? (
              <div className="h-36 animate-pulse border border-[#E3E0D8] bg-[#F5F3EE]" />
            ) : diffError ? (
              <p role="alert" className="alert-error">
                {diffError}
              </p>
            ) : !diffData || !diffData.diff.trim() ? (
              <div className="card-subtle px-5 py-4 text-sm text-[#525866]">
                {diffTargetBranch
                  ? `No committed differences between ${gitStatus.branch || 'main'} and ${diffTargetBranch}.`
                  : 'No tracked file differences against HEAD.'}
              </div>
            ) : (
              <div className="max-h-[520px] overflow-auto border border-[#E3E0D8] bg-[#F5F3EE] font-mono text-xs leading-5">
                {diffLines.map((line, index) => {
                  let cls = 'text-[#1B1E24]';
                  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
                    cls = 'bg-[#F5F3EE] font-semibold text-[#1B1E24]';
                  } else if (line.startsWith('@@')) {
                    cls = 'bg-[#E3E0D8]/60 text-[#525866]';
                  } else if (line.startsWith('+')) {
                    cls = 'bg-[#ECFDF5] text-[#166534]';
                  } else if (line.startsWith('-')) {
                    cls = 'bg-[#FEF2F2] text-[#B91C1C]';
                  }
                  return (
                    <div key={index} className={`whitespace-pre px-4 ${cls}`}>
                      {line || ' '}
                    </div>
                  );
                })}
                {diffData.truncated && (
                  <div className="border-t border-[#E3E0D8] bg-[#F5F3EE] px-4 py-2 text-xs text-[#525866]">
                    Diff truncated at 120 KB.
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* Clone Repository Dialog */}
      {cloneOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#17191E]/50 backdrop-blur-[2px] p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby={cloneTitleId}
          onClick={() => {
            if (!cloning) setCloneOpen(false);
          }}
        >
          <div
            className="w-full max-w-md card rounded-2xl p-6 shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <h2 id={cloneTitleId} className="text-lg font-semibold text-[#1B1E24]">
                Clone GitHub repository
              </h2>
              <button
                type="button"
                onClick={() => setCloneOpen(false)}
                disabled={cloning}
                aria-label="Close dialog"
                className="icon-button -mr-2 -mt-2"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="mt-2 text-sm leading-6 text-[#525866]">
              Clones via HTTPS using the GitHub credential configured in Settings.
            </p>

            <form onSubmit={handleCloneRepo} className="mt-5 space-y-4" noValidate>
              <div>
                <label htmlFor="clone-repo-url" className="block text-sm font-medium text-[#1B1E24]">
                  Repository URL or owner/repo
                </label>
                <input
                  id="clone-repo-url"
                  type="text"
                  value={cloneUrl}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    setCloneUrl(nextUrl);
                    if (!cloneFolderTouched) {
                      setCloneFolder(suggestFolderName(nextUrl));
                    }
                  }}
                  placeholder="owner/private-repo"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  className="field font-mono text-sm"
                />
              </div>

              <div>
                <label htmlFor="clone-folder-name" className="block text-sm font-medium text-[#1B1E24]">
                  Folder name in /workspace
                </label>
                <input
                  id="clone-folder-name"
                  type="text"
                  value={cloneFolder}
                  onChange={(e) => {
                    setCloneFolderTouched(true);
                    setCloneFolder(e.target.value);
                  }}
                  placeholder="private-repo"
                  autoComplete="off"
                  spellCheck={false}
                  className="field font-mono text-sm"
                />
              </div>

              {cloneError && (
                <p role="alert" className="alert-error">
                  {cloneError}
                </p>
              )}

              <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={() => setCloneOpen(false)}
                  disabled={cloning}
                  className="btn btn-secondary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={cloning}
                  className="btn btn-primary"
                >
                  {cloning ? 'Cloning...' : 'Clone repo'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Abort Merge Confirmation Dialog */}
      <ConfirmDialog
        open={confirmAbortOpen}
        title="Abort this merge?"
        description="This runs git merge --abort in the main worktree and discards the in-progress merge state, restoring files to before the merge started."
        confirmLabel="Abort merge"
        busy={abortingMerge}
        error={abortError}
        onCancel={() => {
          if (!abortingMerge) {
            setConfirmAbortOpen(false);
            setAbortError(null);
          }
        }}
        onConfirm={handleConfirmAbortMerge}
      />
    </div>
  );
}
