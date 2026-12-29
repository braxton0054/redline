import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Copy, ExternalLink } from 'lucide-react';
import { apiRequest, formatBytes, formatRelativeDate, formatUptime } from '../lib/api';
import type {
  AgentInstructionsResponse,
  AgentKind,
  AgyPermissionsConfig,
  AgyStatus,
  ApiError,
  AuthStatus,
  GitHubStatus,
  OpenCodePermissionRule,
  OpenCodePermissionsResponse,
  ProviderKeySummary,
  ResourceUsageResponse,
  SettingsResponse,
} from '../shared/types';
import { ConfirmDialog } from './ConfirmDialog';

interface SettingsViewProps {
  authStatus: AuthStatus;
  onPasswordChanged: (expiresAt: string, updatedAt: string) => void;
  onDefaultAgentChanged?: (agent: AgentKind) => void;
  onAgyStatusChanged?: (status: AgyStatus) => void;
  onSignOut: () => Promise<void>;
  onRevokeAll: () => Promise<void>;
  onUnauthorized: () => void;
}

const COMMON_PROVIDERS = [
  { id: 'anthropic', label: 'Anthropic (ANTHROPIC_API_KEY)' },
  { id: 'openai', label: 'OpenAI (OPENAI_API_KEY)' },
  { id: 'google', label: 'Google Gemini (GEMINI_API_KEY)' },
  { id: 'openrouter', label: 'OpenRouter (OPENROUTER_API_KEY)' },
  { id: 'custom', label: 'Custom provider ID' },
];

function friendlyAgyError(raw: string | null | undefined): string {
  const text = (raw || '').trim();
  if (!text) return 'Google sign-in did not complete. Select Connect Google to try again.';
  if (/code 130|sigterm|terminated|cancel/i.test(text)) {
    return 'Sign-in was interrupted. Select Connect Google to start a fresh sign-in.';
  }
  if (/timed out/i.test(text)) {
    return 'Google sign-in timed out. Select Connect Google to try again.';
  }
  if (/not signed in|silent auth failed/i.test(text)) {
    return 'Google did not finish signing in. Paste a fresh authorization code and try again.';
  }
  if (/single-line|authorization code|invalid_auth_code/i.test(text)) {
    return 'Paste the full redirect URL or authorization code on one line.';
  }
  if (/no_active_login/i.test(text)) {
    return 'That sign-in session expired. Select Connect Google to start again.';
  }
  return text;
}

export function SettingsView({
  authStatus,
  onPasswordChanged,
  onDefaultAgentChanged,
  onAgyStatusChanged,
  onSignOut,
  onRevokeAll,
  onUnauthorized,
}: SettingsViewProps) {
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Google Antigravity CLI (agy) state
  const [agyStatus, setAgyStatus] = useState<AgyStatus | null>(null);
  const [agyError, setAgyError] = useState<string | null>(null);
  const [agyLoading, setAgyLoading] = useState(true);
  const [startingLogin, setStartingLogin] = useState(false);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [loginCode, setLoginCode] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const [loginMessage, setLoginMessage] = useState<string | null>(null);
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [confirmLogoutAgyOpen, setConfirmLogoutAgyOpen] = useState(false);
  const [loggingOutAgy, setLoggingOutAgy] = useState(false);

  const [agyMode, setAgyMode] = useState<AgyPermissionsConfig['mode']>('accept-edits');
  const [agyAllowShell, setAgyAllowShell] = useState(false);
  const [savingPerms, setSavingPerms] = useState(false);
  const [permsMessage, setPermsMessage] = useState<string | null>(null);
  const [permsErr, setPermsErr] = useState<string | null>(null);

  // GitHub CLI (gh) state
  const [ghStatus, setGhStatus] = useState<GitHubStatus | null>(null);
  const [ghLoading, setGhLoading] = useState(true);
  const [ghError, setGhError] = useState<string | null>(null);
  const [startingGhLogin, setStartingGhLogin] = useState(false);
  const [ghUserCode, setGhUserCode] = useState<string | null>(null);
  const [ghVerifyUrl, setGhVerifyUrl] = useState<string | null>(null);
  const [copiedGhCode, setCopiedGhCode] = useState(false);
  const [ghMessage, setGhMessage] = useState<string | null>(null);
  const [ghLoginErr, setGhLoginErr] = useState<string | null>(null);
  const [ghTokenInput, setGhTokenInput] = useState('');
  const [savingGhToken, setSavingGhToken] = useState(false);
  const [confirmLogoutGhOpen, setConfirmLogoutGhOpen] = useState(false);
  const [loggingOutGh, setLoggingOutGh] = useState(false);

  // OpenCode Provider API Keys state
  const [selectedProvider, setSelectedProvider] = useState('anthropic');
  const [customProviderId, setCustomProviderId] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keySuccess, setKeySuccess] = useState<string | null>(null);

  const [removeKeyTarget, setRemoveKeyTarget] = useState<ProviderKeySummary | null>(null);
  const [removingKey, setRemovingKey] = useState(false);
  const [removeKeyError, setRemoveKeyError] = useState<string | null>(null);

  // Default agent & per-agent models
  const [defaultAgent, setDefaultAgent] = useState<AgentKind>('opencode');
  const [savingDefaultAgent, setSavingDefaultAgent] = useState(false);
  const [defaultAgentMsg, setDefaultAgentMsg] = useState<string | null>(null);
  const [defaultAgentErr, setDefaultAgentErr] = useState<string | null>(null);

  const [modelProviderId, setModelProviderId] = useState('');
  const [modelId, setModelId] = useState('');
  const [agyModelId, setAgyModelId] = useState('');
  const [savingModel, setSavingModel] = useState(false);
  const [savingAgyModel, setSavingAgyModel] = useState(false);
  const [modelMessage, setModelMessage] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [agyModelMsg, setAgyModelMsg] = useState<string | null>(null);
  const [agyModelErr, setAgyModelErr] = useState<string | null>(null);

  const [liveModelId, setLiveModelId] = useState('gemini-4-live');
  const [savingLiveModel, setSavingLiveModel] = useState(false);
  const [liveModelMsg, setLiveModelMsg] = useState<string | null>(null);
  const [liveModelErr, setLiveModelErr] = useState<string | null>(null);

  // Separate Agent Instructions (AGENTS.md vs GEMINI.md)
  const [instAgent, setInstAgent] = useState<AgentKind>('opencode');
  const [instData, setInstData] = useState<AgentInstructionsResponse | null>(null);
  const [instDraft, setInstDraft] = useState('');
  const [instLoading, setInstLoading] = useState(false);
  const [savingInst, setSavingInst] = useState(false);
  const [instMsg, setInstMsg] = useState<string | null>(null);
  const [instErr, setInstErr] = useState<string | null>(null);

  // OpenCode permissions (opencode.json)
  const [ocPerms, setOcPerms] = useState<OpenCodePermissionRule>({});
  const [ocPermsPath, setOcPermsPath] = useState('~/.config/opencode/opencode.json');
  const [savingOcPerms, setSavingOcPerms] = useState(false);
  const [ocPermsMsg, setOcPermsMsg] = useState<string | null>(null);
  const [ocPermsErr, setOcPermsErr] = useState<string | null>(null);

  // Sandbox resource usage
  const [resources, setResources] = useState<ResourceUsageResponse | null>(null);
  const [resourcesLoading, setResourcesLoading] = useState(false);
  const [resourcesErr, setResourcesErr] = useState<string | null>(null);

  // Password & sessions state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSuccess, setPwSuccess] = useState<string | null>(null);

  const [confirmSignOutOpen, setConfirmSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const isEnvManaged = authStatus.passwordSource === 'env';

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await apiRequest<SettingsResponse>('/api/settings');
      setSettings(data);
      setDefaultAgent(data.defaultAgent || 'opencode');
      setModelProviderId(data.agentModels?.opencode?.providerID || data.defaultModel?.providerID || '');
      setModelId(data.agentModels?.opencode?.modelID || data.defaultModel?.modelID || '');
      setAgyModelId(data.agentModels?.agy?.modelID || '');
      setLiveModelId(data.liveModel || 'gemini-4-live');
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setLoadError(apiErr.error || 'Could not load settings.');
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  const loadAgyStatus = useCallback(async () => {
    setAgyLoading(true);
    setAgyError(null);
    try {
      const data = await apiRequest<AgyStatus>('/api/agy/status');
      setAgyStatus(data);
      onAgyStatusChanged?.(data);
      setAgyMode(data.permissions.mode);
      setAgyAllowShell(data.permissions.allowShellInWorkspace);
      if (data.loginFlow.authUrl) {
        setLoginUrl(data.loginFlow.authUrl);
      }
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setAgyError(apiErr.error || 'Antigravity status unavailable.');
    } finally {
      setAgyLoading(false);
    }
  }, [onAgyStatusChanged, onUnauthorized]);

  const loadGitHubStatus = useCallback(
    async (quiet = false) => {
      if (!quiet) {
        setGhLoading(true);
        setGhError(null);
      }
      try {
        const data = await apiRequest<GitHubStatus>('/api/github/status');
        setGhStatus(data);
        if (data.connected) {
          setGhUserCode(null);
          setGhVerifyUrl(null);
        } else if (data.deviceFlow.userCode) {
          setGhUserCode(data.deviceFlow.userCode);
          setGhVerifyUrl(data.deviceFlow.verificationUrl || 'https://github.com/login/device');
        }
        if (data.deviceFlow.status === 'error' && data.deviceFlow.error) {
          setGhLoginErr(data.deviceFlow.error);
        }
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        if (!quiet) {
          setGhError(apiErr.error || 'GitHub status unavailable.');
        }
      } finally {
        if (!quiet) {
          setGhLoading(false);
        }
      }
    },
    [onUnauthorized]
  );

  const loadInstructions = useCallback(
    async (agent: AgentKind) => {
      setInstLoading(true);
      setInstErr(null);
      try {
        const res = await apiRequest<AgentInstructionsResponse>(`/api/agents/${agent}/instructions`);
        setInstData(res);
        setInstDraft(res.content);
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setInstErr(apiErr.error || 'Could not load agent instructions.');
      } finally {
        setInstLoading(false);
      }
    },
    [onUnauthorized]
  );

  const loadOpenCodePermissions = useCallback(async () => {
    try {
      const res = await apiRequest<OpenCodePermissionsResponse>('/api/opencode/permissions');
      setOcPerms(res.permissions || {});
      setOcPermsPath(res.path);
    } catch {
      // Ignore if sandbox unavailable
    }
  }, []);

  const loadResources = useCallback(async () => {
    setResourcesLoading(true);
    setResourcesErr(null);
    try {
      const res = await apiRequest<ResourceUsageResponse>('/api/resources');
      setResources(res);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setResourcesErr(apiErr.error || 'Sandbox resource usage unavailable.');
    } finally {
      setResourcesLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void loadSettings();
    void loadAgyStatus();
    void loadGitHubStatus();
    void loadOpenCodePermissions();
    void loadResources();
  }, [loadSettings, loadAgyStatus, loadGitHubStatus, loadOpenCodePermissions, loadResources]);

  useEffect(() => {
    setInstMsg(null);
    setInstErr(null);
    void loadInstructions(instAgent);
  }, [instAgent, loadInstructions]);

  // Poll GitHub auth status while device flow is waiting for approval.
  useEffect(() => {
    if (!ghUserCode || ghStatus?.connected) return;
    const timer = setInterval(() => {
      void loadGitHubStatus(true);
    }, 3000);
    return () => clearInterval(timer);
  }, [ghUserCode, ghStatus?.connected, loadGitHubStatus]);

  async function handleStartGoogleLogin() {
    setStartingLogin(true);
    setLoginErr(null);
    setLoginMessage(null);
    setLoginUrl(null);
    setLoginCode('');
    try {
      const res = await apiRequest<{
        status: string;
        authUrl: string | null;
        error: string | null;
        outputTail?: string;
      }>('/api/agy/login/start', { method: 'POST' });

      if (res.authUrl) {
        setLoginUrl(res.authUrl);
      } else if (res.error) {
        setLoginErr(friendlyAgyError(res.error));
      } else {
        setLoginErr('Could not get a Google sign-in link. Select Connect Google to try again.');
      }
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setLoginErr(friendlyAgyError(apiErr.error || 'Failed to start Google sign-in.'));
    } finally {
      setStartingLogin(false);
    }
  }

  async function handleSubmitGoogleCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = loginCode.trim();
    if (!trimmed) {
      setLoginErr('Paste the authorization code from Google.');
      return;
    }
    setSubmittingCode(true);
    setLoginErr(null);
    setLoginMessage(null);
    try {
      const res = await apiRequest<{ ok: boolean; status: AgyStatus }>('/api/agy/login/code', {
        method: 'POST',
        body: { code: trimmed },
      });
      setAgyStatus(res.status);
      onAgyStatusChanged?.(res.status);
      setLoginCode('');
      if (res.ok) {
        setLoginUrl(null);
        setLoginMessage('Connected. Antigravity is ready to use in Chat and Group discussions.');
      } else {
        setLoginErr(
          friendlyAgyError(
            res.status.loginFlow.error ||
              'Google did not finish signing in. Paste a fresh authorization code and try again.'
          )
        );
      }
    } catch (err) {
      const apiErr = err as ApiError;
      setLoginErr(friendlyAgyError(apiErr.error || 'Failed to submit authorization code.'));
    } finally {
      setSubmittingCode(false);
    }
  }

  async function handleCancelGoogleLogin() {
    setLoginUrl(null);
    setLoginCode('');
    setLoginErr(null);
    try {
      await apiRequest('/api/agy/login/cancel', { method: 'POST' });
      await loadAgyStatus();
    } catch {
      // Ignore
    }
  }

  async function handleConfirmLogoutAgy() {
    setLoggingOutAgy(true);
    try {
      const res = await apiRequest<{ ok: boolean; status: AgyStatus }>('/api/agy/logout', {
        method: 'POST',
      });
      setAgyStatus(res.status);
      onAgyStatusChanged?.(res.status);
      setLoginUrl(null);
      setLoginCode('');
      setLoginMessage('Signed out of Google Antigravity CLI.');
      setConfirmLogoutAgyOpen(false);
    } catch (err) {
      const apiErr = err as ApiError;
      setLoginErr(apiErr.error || 'Failed to sign out of Google.');
      setConfirmLogoutAgyOpen(false);
    } finally {
      setLoggingOutAgy(false);
    }
  }

  async function handleSaveAgyPermissions(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingPerms(true);
    setPermsErr(null);
    setPermsMessage(null);
    try {
      const saved = await apiRequest<AgyPermissionsConfig>('/api/agy/permissions', {
        method: 'PUT',
        body: { mode: agyMode, allowShellInWorkspace: agyAllowShell },
      });
      setAgyMode(saved.mode);
      setAgyAllowShell(saved.allowShellInWorkspace);
      setPermsMessage('Saved Antigravity permissions to ~/.gemini/antigravity-cli/settings.json.');
      await loadAgyStatus();
    } catch (err) {
      const apiErr = err as ApiError;
      setPermsErr(apiErr.error || 'Could not save permissions.');
    } finally {
      setSavingPerms(false);
    }
  }

  async function handleStartGitHubLogin() {
    setStartingGhLogin(true);
    setGhLoginErr(null);
    setGhMessage(null);
    setGhUserCode(null);
    setGhVerifyUrl(null);
    try {
      const res = await apiRequest<{
        userCode: string | null;
        verificationUrl: string | null;
        status: GitHubStatus;
      }>('/api/github/login/start', { method: 'POST' });
      setGhStatus(res.status);
      if (res.userCode) {
        setGhUserCode(res.userCode);
        setGhVerifyUrl(res.verificationUrl || 'https://github.com/login/device');
      }
      if (res.status.connected) {
        setGhMessage(
          res.status.username
            ? `Connected to GitHub as ${res.status.username}.`
            : 'Connected to GitHub.'
        );
      } else if (res.status.deviceFlow.error) {
        setGhLoginErr(res.status.deviceFlow.error);
      } else if (!res.userCode) {
        setGhMessage('Device login started. Waiting for GitHub to return a one-time code.');
      }
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setGhLoginErr(apiErr.error || 'Could not start GitHub device login.');
    } finally {
      setStartingGhLogin(false);
    }
  }

  async function handleCancelGitHubLogin() {
    setGhUserCode(null);
    setGhVerifyUrl(null);
    setGhLoginErr(null);
    setGhMessage(null);
    try {
      await apiRequest('/api/github/login/cancel', { method: 'POST' });
      await loadGitHubStatus(true);
    } catch {
      // Ignore cancel errors.
    }
  }

  async function handleConnectGitHubToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = ghTokenInput.trim();
    if (token.length < 10) {
      setGhLoginErr('Paste a valid GitHub personal access token.');
      return;
    }
    setSavingGhToken(true);
    setGhLoginErr(null);
    setGhMessage(null);
    try {
      const res = await apiRequest<{ ok: boolean; status: GitHubStatus }>('/api/github/token', {
        method: 'POST',
        body: { token },
      });
      setGhTokenInput('');
      setGhStatus(res.status);
      setGhUserCode(null);
      setGhVerifyUrl(null);
      if (res.status.connected) {
        setGhMessage(
          res.status.username
            ? `Connected to GitHub as ${res.status.username} using token.`
            : 'Connected to GitHub using token.'
        );
      } else {
        setGhLoginErr(res.status.error || 'Token was submitted, but GitHub still reports disconnected.');
      }
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setGhLoginErr(apiErr.error || 'Could not connect with that GitHub token.');
    } finally {
      setSavingGhToken(false);
    }
  }

  async function handleConfirmLogoutGitHub() {
    setLoggingOutGh(true);
    setGhLoginErr(null);
    try {
      const res = await apiRequest<{ ok: boolean; status: GitHubStatus }>('/api/github/logout', {
        method: 'POST',
      });
      setGhStatus(res.status);
      setGhUserCode(null);
      setGhVerifyUrl(null);
      setGhMessage('Signed out of GitHub CLI.');
      setConfirmLogoutGhOpen(false);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setGhLoginErr(apiErr.error || 'Failed to disconnect GitHub.');
      setConfirmLogoutGhOpen(false);
    } finally {
      setLoggingOutGh(false);
    }
  }

  async function handleSaveProviderKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setKeyError(null);
    setKeySuccess(null);

    const providerId = (
      selectedProvider === 'custom' ? customProviderId : selectedProvider
    )
      .trim()
      .toLowerCase();

    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(providerId)) {
      setKeyError('Enter a valid lowercase provider ID (e.g. anthropic, openai, google).');
      return;
    }
    if (apiKeyInput.trim().length < 8) {
      setKeyError('Enter a valid API key (at least 8 characters).');
      return;
    }

    setSavingKey(true);
    try {
      const result = await apiRequest<{
        providerKey: ProviderKeySummary;
        sandboxSynced: boolean;
        sandboxSyncNote: string;
      }>('/api/settings/provider-key', {
        method: 'PUT',
        body: { providerId, apiKey: apiKeyInput.trim() },
      });
      setApiKeyInput('');
      setCustomProviderId('');
      setKeySuccess(result.sandboxSyncNote);
      await loadSettings();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setKeyError(apiErr.error || 'Could not save API key.');
    } finally {
      setSavingKey(false);
    }
  }

  async function handleConfirmRemoveKey() {
    if (!removeKeyTarget) return;
    setRemovingKey(true);
    setRemoveKeyError(null);
    try {
      await apiRequest(`/api/settings/provider-key/${encodeURIComponent(removeKeyTarget.providerId)}`, {
        method: 'DELETE',
      });
      setRemoveKeyTarget(null);
      await loadSettings();
    } catch (err) {
      const apiErr = err as ApiError;
      setRemoveKeyError(apiErr.error || 'Could not remove API key.');
    } finally {
      setRemovingKey(false);
    }
  }

  async function handleSaveDefaultAgent(nextAgent: AgentKind) {
    setSavingDefaultAgent(true);
    setDefaultAgentErr(null);
    setDefaultAgentMsg(null);
    try {
      await apiRequest('/api/settings/defaults', {
        method: 'PUT',
        body: { defaultAgent: nextAgent },
      });
      setDefaultAgent(nextAgent);
      onDefaultAgentChanged?.(nextAgent);
      setDefaultAgentMsg(
        `Default agent set to ${nextAgent === 'agy' ? 'Antigravity (agy)' : 'OpenCode'}.`
      );
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setDefaultAgentErr(apiErr.error || 'Could not save default agent.');
    } finally {
      setSavingDefaultAgent(false);
    }
  }

  async function handleSaveModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setModelError(null);
    setModelMessage(null);
    setSavingModel(true);
    try {
      await apiRequest('/api/settings/model', {
        method: 'PUT',
        body: { agent: 'opencode', providerID: modelProviderId.trim(), modelID: modelId.trim() },
      });
      setModelMessage('OpenCode model preference saved.');
      await loadSettings();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setModelError(apiErr.error || 'Could not save OpenCode model preference.');
    } finally {
      setSavingModel(false);
    }
  }

  async function handleSaveAgyModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAgyModelErr(null);
    setAgyModelMsg(null);
    setSavingAgyModel(true);
    try {
      await apiRequest('/api/settings/model', {
        method: 'PUT',
        body: { agent: 'agy', modelID: agyModelId.trim() },
      });
      setAgyModelMsg('Antigravity model preference saved (passed via --model).');
      await loadSettings();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setAgyModelErr(apiErr.error || 'Could not save Antigravity model preference.');
    } finally {
      setSavingAgyModel(false);
    }
  }

  async function handleSaveLiveModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLiveModelErr(null);
    setLiveModelMsg(null);
    setSavingLiveModel(true);
    try {
      const res = await apiRequest<{ liveModel: string }>('/api/settings/live-model', {
        method: 'PUT',
        body: { liveModel: liveModelId.trim() || 'gemini-4-live' },
      });
      setLiveModelId(res.liveModel);
      setLiveModelMsg(`Gemini Live voice model saved (${res.liveModel}).`);
      await loadSettings();
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setLiveModelErr(apiErr.error || 'Could not save Gemini Live model.');
    } finally {
      setSavingLiveModel(false);
    }
  }

  async function handleSaveInstructions(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingInst(true);
    setInstErr(null);
    setInstMsg(null);
    try {
      const res = await apiRequest<AgentInstructionsResponse & { backupCreated?: string | null }>(
        `/api/agents/${instAgent}/instructions`,
        { method: 'PUT', body: { content: instDraft } }
      );
      setInstData(res);
      setInstDraft(res.content);
      setInstMsg(
        res.backupCreated
          ? `Saved ${res.path}. Backup created: ${res.backupCreated}.`
          : `Saved ${res.path}.`
      );
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setInstErr(apiErr.error || 'Could not save agent instructions.');
    } finally {
      setSavingInst(false);
    }
  }

  async function handleSaveOpenCodePermissions(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingOcPerms(true);
    setOcPermsErr(null);
    setOcPermsMsg(null);
    try {
      const res = await apiRequest<OpenCodePermissionsResponse & { backupCreated?: string | null }>(
        '/api/opencode/permissions',
        { method: 'PUT', body: { permissions: ocPerms } }
      );
      setOcPerms(res.permissions || {});
      setOcPermsMsg(
        res.backupCreated
          ? `Validated & saved to opencode.json (backup: ${res.backupCreated}).`
          : 'Validated & saved to opencode.json.'
      );
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setOcPermsErr(apiErr.error || 'Could not save OpenCode permissions.');
    } finally {
      setSavingOcPerms(false);
    }
  }

  async function handleChangePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPwError(null);
    setPwSuccess(null);

    if (!currentPassword) {
      setPwError('Enter your current password.');
      return;
    }
    if (newPassword.length < 10) {
      setPwError('New password must be at least 10 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError('New passwords do not match.');
      return;
    }

    setSavingPassword(true);
    try {
      const result = await apiRequest<{
        expiresAt: string;
        passwordUpdatedAt: string;
      }>('/api/auth/change-password', {
        method: 'POST',
        body: { currentPassword, newPassword, confirmPassword },
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwSuccess('Password updated. All previous sessions were revoked.');
      onPasswordChanged(result.expiresAt, result.passwordUpdatedAt);
    } catch (err) {
      const apiErr = err as ApiError;
      setPwError(apiErr.error || 'Could not update password.');
    } finally {
      setSavingPassword(false);
    }
  }

  const safeLoginUrl =
    loginUrl && loginUrl.startsWith('https://') ? loginUrl : null;

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="eyebrow">Workspace configuration</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-[-0.03em] text-[#1B1E24] sm:text-[32px]">
            Settings
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-6 text-[#525866]">
            Connect agents and GitHub, manage provider keys, permissions, instructions, and account security.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href="#section-google" className="btn btn-secondary min-h-[44px] px-3.5">
            Google Antigravity
          </a>
          <a href="#section-github" className="btn btn-secondary min-h-[44px] px-3.5">
            GitHub
          </a>
          <a href="#section-security" className="btn btn-secondary min-h-[44px] px-3.5">
            Security
          </a>
        </div>
      </header>

      {/* Default Agent & Sandbox Resource Usage */}
      <section aria-label="Default agent" className="card space-y-4 p-5 sm:p-6">
        <div>
          <h2 className="text-base font-semibold text-[#1B1E24]">Default agent</h2>
          <p className="mt-1 text-sm text-[#525866]">
            Used as the starting agent when you open Chat. You can still switch agents per conversation.
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          {(
            [
              { id: 'opencode', label: 'OpenCode' },
              { id: 'agy', label: 'Antigravity (agy)' },
            ] as const
          ).map((option) => {
            const active = defaultAgent === option.id;
            return (
              <button
                key={option.id}
                type="button"
                disabled={savingDefaultAgent}
                onClick={() => void handleSaveDefaultAgent(option.id)}
                aria-pressed={active}
                className={`btn min-h-[48px] ${
                  active ? 'btn-primary' : 'btn-secondary'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        {defaultAgentErr && (
          <p role="alert" className="alert-error">
            {defaultAgentErr}
          </p>
        )}
        {defaultAgentMsg && (
          <p role="status" className="alert-success">
            {defaultAgentMsg}
          </p>
        )}
      </section>

      {/* Google Antigravity CLI (agy) */}
      <section
        id="section-google"
        aria-label="Google Antigravity"
        className="card scroll-mt-24 overflow-hidden"
      >
        <div className="flex flex-col gap-4 border-b border-[#E3E0D8] px-6 py-5 sm:flex-row sm:items-start sm:justify-between sm:px-7">
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-base font-semibold text-[#1B1E24]">Google Antigravity</h2>
              <span className="rounded-full border border-[#E3E0D8] bg-[#F5F3EE] px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wider text-[#5C6370]">
                agy
              </span>
            </div>
            <p className="mt-1 max-w-2xl text-sm leading-6 text-[#525866]">
              Sign in with Google once to run Antigravity inside Chat and Group discussions. Credentials are saved securely in the sandbox volume.
            </p>
          </div>
          {agyStatus && (
            <span
              className={`inline-flex w-fit shrink-0 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${
                agyStatus.installed && agyStatus.signedIn
                  ? 'border-[#15803d]/25 bg-[#F0FDF4] text-[#166534]'
                  : 'border-[#8B877E] bg-[#F5F3EE] text-[#525866]'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  agyStatus.installed && agyStatus.signedIn ? 'bg-[#16A34A]' : 'bg-[#9CA3AF]'
                }`}
              />
              {!agyStatus.installed
                ? 'Not installed'
                : agyStatus.signedIn
                  ? 'Connected'
                  : 'Not connected'}
            </span>
          )}
        </div>

        <div className="space-y-6 px-6 py-6 sm:px-7">
          {agyLoading && !agyStatus ? (
            <div className="h-28 animate-pulse rounded-xl border border-[#E3E0D8] bg-[#F5F3EE]" />
          ) : agyError ? (
            <div role="alert" className="rounded-xl border border-[#D91E2A]/25 bg-[#FEF2F2] p-5 text-sm text-[#B91C1C]">
              <p className="font-medium">Could not reach the sandbox</p>
              <p className="mt-1 text-[#7F1D1D]">{agyError}</p>
            </div>
          ) : agyStatus ? (
            <>
              {!agyStatus.installed ? (
                <p role="alert" className="rounded-xl border border-[#E0A11A]/35 bg-[#FFF8E8] px-4 py-3 text-sm text-[#7A4B00]">
                  Antigravity CLI is not installed in this sandbox. Redeploy with <span className="font-mono">INSTALL_AGY=true</span>.
                </p>
              ) : agyStatus.signedIn ? (
                <div className="flex flex-col gap-4 rounded-xl border border-[#E3E0D8] bg-[#F5F3EE] p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-sm font-semibold text-[#1B1E24]">Connected to Google</p>
                    <p className="mt-1 text-sm text-[#525866]">
                      Antigravity is ready. Pick <span className="font-medium text-[#1B1E24]">Antigravity</span> in Chat, or use Group mode with OpenCode.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setConfirmLogoutAgyOpen(true)}
                    className="min-h-[44px] shrink-0 whitespace-nowrap rounded-lg border border-[#D91E2A]/40 bg-[#FCFBF8] px-4 text-sm font-medium text-[#B91721] transition-colors hover:bg-[#FEF2F2]"
                  >
                    Disconnect Google
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-4 rounded-xl border border-[#E3E0D8] bg-[#F5F3EE] p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-sm font-semibold text-[#1B1E24]">Not connected</p>
                    <p className="mt-1 text-sm text-[#525866]">
                      Connect your Google account to use Antigravity. You&apos;ll open Google&apos;s sign-in page, then paste the code back here.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleStartGoogleLogin()}
                    disabled={startingLogin}
                    className="min-h-[44px] shrink-0 whitespace-nowrap rounded-lg bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {startingLogin ? 'Opening Google...' : 'Connect Google'}
                  </button>
                </div>
              )}

              {loginMessage && (
                <p role="status" className="rounded-xl border border-[#15803d]/25 bg-[#F0FDF4] px-4 py-3 text-sm text-[#166534]">
                  {loginMessage}
                </p>
              )}

              {loginErr && (
                <div role="alert" className="rounded-xl border border-[#D91E2A]/25 bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
                  <p>{friendlyAgyError(loginErr)}</p>
                  {safeLoginUrl && (
                    <button
                      type="button"
                      onClick={() => void handleStartGoogleLogin()}
                      disabled={startingLogin}
                      className="mt-2 text-sm font-medium text-[#B91721] underline underline-offset-2 disabled:opacity-50"
                    >
                      Start a fresh sign-in
                    </button>
                  )}
                </div>
              )}

              {safeLoginUrl && (
                <div className="space-y-5 rounded-xl border border-[#8B877E] bg-[#FCFBF8] p-5">
                  <div className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#1B1E24] text-xs font-semibold text-white">1</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-[#1B1E24]">Open the Google sign-in page</p>
                      <p className="mt-1 text-sm leading-6 text-[#525866]">
                        Sign in with the Google account that has Antigravity access. Google will redirect to an Antigravity callback page.
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2.5">
                        <a
                          href={safeLoginUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#1B1E24] px-4 text-sm font-medium text-white transition-colors hover:bg-[#17191E]"
                        >
                          <ExternalLink className="h-4 w-4" />
                          Open Google sign-in
                        </a>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(safeLoginUrl);
                              setCopiedUrl(true);
                              setTimeout(() => setCopiedUrl(false), 2000);
                            } catch {
                              setCopiedUrl(false);
                            }
                          }}
                          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#8B877E] bg-[#FCFBF8] px-4 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#F5F3EE]"
                        >
                          <Copy className="h-4 w-4" />
                          {copiedUrl ? 'Copied' : 'Copy link'}
                        </button>
                      </div>
                      <details className="mt-3">
                        <summary className="cursor-pointer text-xs font-medium text-[#525866] hover:text-[#1B1E24]">
                          Show full sign-in URL
                        </summary>
                        <p className="mt-2 break-all rounded-lg bg-[#F5F3EE] p-3 font-mono text-[11px] leading-5 text-[#525866]">
                          {safeLoginUrl}
                        </p>
                      </details>
                    </div>
                  </div>

                  <form onSubmit={handleSubmitGoogleCode} className="flex items-start gap-3 border-t border-[#E3E0D8] pt-5">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#1B1E24] text-xs font-semibold text-white">2</span>
                    <div className="min-w-0 flex-1 space-y-3">
                      <div>
                        <label htmlFor="agy-auth-code" className="block text-sm font-semibold text-[#1B1E24]">
                          Paste the code or full callback URL from Google
                        </label>
                        <p className="mt-0.5 text-xs leading-5 text-[#525866]">
                          Copy the address bar URL from the page Google opened, or just the authorization code. Both work.
                        </p>
                      </div>
                      <div className="flex flex-col gap-2.5 sm:flex-row">
                        <input
                          id="agy-auth-code"
                          type="text"
                          value={loginCode}
                          onChange={(event) => setLoginCode(event.target.value)}
                          autoComplete="off"
                          spellCheck={false}
                          maxLength={4096}
                          placeholder="Paste authorization code or https://antigravity.google/oauth-callback?..."
                          className="min-h-[44px] w-full flex-1 rounded-lg border border-[#8B877E] bg-[#FCFBF8] px-3.5 font-mono text-xs text-[#1B1E24] placeholder:text-[#9CA3AF] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
                        />
                        <button
                          type="submit"
                          disabled={submittingCode || !loginCode.trim()}
                          className="min-h-[44px] shrink-0 whitespace-nowrap rounded-lg bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          {submittingCode ? 'Connecting...' : 'Finish sign-in'}
                        </button>
                      </div>
                    </div>
                  </form>

                  <div className="border-t border-[#E3E0D8] pt-4">
                    <button
                      type="button"
                      onClick={() => void handleCancelGoogleLogin()}
                      className="text-sm font-medium text-[#525866] underline underline-offset-2 hover:text-[#1B1E24]"
                    >
                      Cancel sign-in
                    </button>
                  </div>
                </div>
              )}

              <details className="rounded-xl border border-[#E3E0D8] bg-[#F5F3EE] px-4 py-3 text-sm">
                <summary className="cursor-pointer select-none font-medium text-[#525866] hover:text-[#1B1E24]">
                  Connection diagnostics
                </summary>
                <dl className="mt-4 divide-y divide-[#E3E0D8] border-t border-[#E3E0D8] text-xs">
                  <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:justify-between">
                    <dt className="text-[#5C6370]">CLI version</dt>
                    <dd className="font-mono text-[#1B1E24]">{agyStatus.version || agyStatus.checkError || '—'}</dd>
                  </div>
                  <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:justify-between">
                    <dt className="text-[#5C6370]">Status note</dt>
                    <dd className="break-all font-mono text-[#525866]">{agyStatus.statusNote || '—'}</dd>
                  </div>
                  <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:justify-between">
                    <dt className="text-[#5C6370]">Token storage</dt>
                    <dd className="font-mono text-[#525866]">
                      {agyStatus.hasDbusSession ? 'System keyring (D-Bus)' : 'File fallback in ~/.gemini'}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:justify-between">
                    <dt className="text-[#5C6370]">Persisted token candidates</dt>
                    <dd className="break-all font-mono text-[#525866]">
                      {agyStatus.tokenCandidates.length > 0
                        ? agyStatus.tokenCandidates.join(' · ')
                        : 'None detected yet'}
                    </dd>
                  </div>
                  {agyStatus.persistedFiles.length > 0 && (
                    <div className="flex flex-col gap-1 py-2.5 sm:flex-row sm:justify-between">
                      <dt className="text-[#5C6370]">Files in ~/.gemini</dt>
                      <dd className="break-all font-mono text-[#525866]">
                        {agyStatus.persistedFiles
                          .slice(0, 8)
                          .map((f) => `${f.path} (${formatBytes(f.size)})`)
                          .join(' · ')}
                      </dd>
                    </div>
                  )}
                  {agyStatus.keyringWarning && (
                    <div className="py-2.5 text-[#525866]">{agyStatus.keyringWarning}</div>
                  )}
                </dl>
              </details>

              {/* Antigravity Headless Permissions */}
              <form onSubmit={handleSaveAgyPermissions} className="max-w-xl space-y-4 rounded-xl border border-[#E3E0D8] p-5">
                <div>
                  <h3 className="text-sm font-semibold text-[#1B1E24]">Headless permissions</h3>
                  <p className="mt-1 text-xs leading-5 text-[#525866]">
                    Controls how <span className="font-mono">agy -p</span> acts in Chat. File read/write rules stay restricted to <span className="font-mono">/workspace/</span>.
                  </p>
                </div>

                <div>
                  <label htmlFor="agy-mode-select" className="block text-sm font-medium text-[#1B1E24]">
                    Execution mode
                  </label>
                  <select
                    id="agy-mode-select"
                    value={agyMode}
                    onChange={(event) => setAgyMode(event.target.value as AgyPermissionsConfig['mode'])}
                    className="mt-2 min-h-[44px] w-full rounded-lg border border-[#8B877E] bg-[#FCFBF8] px-3.5 text-sm text-[#1B1E24] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
                  >
                    <option value="accept-edits">accept-edits · write files in /workspace</option>
                    <option value="auto">auto · safe reversible actions</option>
                    <option value="plan">plan · read-only planning</option>
                  </select>
                </div>

                <label className="flex min-h-[48px] cursor-pointer items-center gap-3 rounded-lg border border-[#E3E0D8] bg-[#F5F3EE] px-4 py-3">
                  <input
                    type="checkbox"
                    checked={agyAllowShell}
                    onChange={(event) => setAgyAllowShell(event.target.checked)}
                    className="h-5 w-5 accent-[#D91E2A]"
                  />
                  <span className="text-sm text-[#1B1E24]">
                    Allow shell commands inside <span className="font-mono">/workspace</span>
                  </span>
                </label>

                {permsErr && (
                  <p role="alert" className="rounded-lg border border-[#D91E2A]/25 bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
                    {permsErr}
                  </p>
                )}
                {permsMessage && (
                  <p role="status" className="rounded-lg border border-[#15803d]/25 bg-[#F0FDF4] px-4 py-3 text-sm text-[#166534]">
                    {permsMessage}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={savingPerms}
                  className="min-h-[44px] whitespace-nowrap rounded-lg border border-[#8B877E] bg-[#FCFBF8] px-4 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#F5F3EE] disabled:opacity-60"
                >
                  {savingPerms ? 'Saving...' : 'Save permissions'}
                </button>
              </form>
            </>
          ) : null}
        </div>
      </section>

      {/* GitHub CLI Connection */}
      <section id="section-github" aria-label="GitHub connection" className="card scroll-mt-24 space-y-6 p-5 sm:p-6">
        <div>
          <h2 className="text-base font-semibold text-[#1B1E24]">GitHub (gh)</h2>
          <p className="mt-1 text-sm text-[#525866]">
            Connect GitHub inside the sandbox so you can clone private repositories, pull, push, and review branches. Credentials persist in <span className="font-mono">/home/node/.config/gh</span>.
          </p>
        </div>

        {ghLoading ? (
          <div className="h-24 animate-pulse border border-[#E3E0D8] bg-[#F5F3EE]" />
        ) : ghError ? (
          <div role="alert" className="border border-[#D91E2A]/30 bg-[#FCFBF8] p-5 text-sm text-[#525866]">
            <p className="font-medium text-[#D91E2A]">Sandbox unreachable</p>
            <p className="mt-1">{ghError}</p>
          </div>
        ) : ghStatus ? (
          <div className="space-y-6">
            <dl className="divide-y divide-[#E3E0D8] border border-[#E3E0D8] bg-[#FCFBF8] text-sm">
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">Status</dt>
                <dd className="font-medium text-[#1B1E24]">
                  {!ghStatus.installed
                    ? 'gh not installed'
                    : ghStatus.connected
                      ? `Connected${ghStatus.username ? ` as ${ghStatus.username}` : ''}`
                      : 'Not connected'}
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">Auth source</dt>
                <dd className="font-mono text-xs text-[#1B1E24]">
                  {ghStatus.authSource === 'env_token'
                    ? 'GH_TOKEN environment variable'
                    : ghStatus.authSource === 'hosts_file'
                      ? ghStatus.configPath
                      : 'None'}
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                <dt className="text-[#525866]">Git credential helper</dt>
                <dd className="font-mono text-xs text-[#1B1E24]">
                  {ghStatus.gitHelperConfigured ? 'Configured (gh)' : 'Will configure on login / clone'}
                </dd>
              </div>
              {ghStatus.scopes.length > 0 && (
                <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
                  <dt className="text-[#525866]">Token scopes</dt>
                  <dd className="font-mono text-xs text-[#1B1E24]">{ghStatus.scopes.join(', ')}</dd>
                </div>
              )}
            </dl>

            {ghMessage && (
              <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
                {ghMessage}
              </p>
            )}
            {ghLoginErr && (
              <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
                {ghLoginErr}
              </p>
            )}

            <div className="flex flex-wrap gap-3">
              {ghStatus.connected ? (
                <button
                  type="button"
                  onClick={() => setConfirmLogoutGhOpen(true)}
                  disabled={ghStatus.authSource === 'env_token'}
                  className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-[#FCFBF8] px-5 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5 disabled:opacity-45"
                >
                  Log out
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void handleStartGitHubLogin()}
                    disabled={!ghStatus.installed || startingGhLogin}
                    className="min-h-[48px] whitespace-nowrap bg-[#1B1E24] px-6 text-sm font-medium text-white transition-colors hover:bg-[#17191E] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {startingGhLogin ? 'Starting device flow...' : 'Connect GitHub'}
                  </button>
                  {ghUserCode && (
                    <button
                      type="button"
                      onClick={() => void handleCancelGitHubLogin()}
                      className="min-h-[48px] whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE]"
                    >
                      Cancel login
                    </button>
                  )}
                </>
              )}
            </div>

            {ghUserCode && !ghStatus.connected && (
              <div className="space-y-4 border border-[#E3E0D8] bg-[#F5F3EE] p-5">
                <p className="text-sm font-medium text-[#1B1E24]">
                  Enter this one-time code on GitHub
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <code className="border border-[#8B877E] bg-[#FCFBF8] px-4 py-2.5 font-mono text-xl font-semibold tracking-widest text-[#1B1E24]">
                    {ghUserCode}
                  </code>
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard?.writeText(ghUserCode).catch(() => undefined);
                      setCopiedGhCode(true);
                      setTimeout(() => setCopiedGhCode(false), 1800);
                    }}
                    className="inline-flex min-h-[48px] items-center gap-2 border border-[#8B877E] bg-[#FCFBF8] px-4 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE]"
                  >
                    <Copy className="h-4 w-4" />
                    {copiedGhCode ? 'Copied' : 'Copy code'}
                  </button>
                  <a
                    href={ghVerifyUrl || 'https://github.com/login/device'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[48px] items-center gap-2 border border-[#1B1E24] bg-[#FCFBF8] px-4 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE]"
                  >
                    <ExternalLink className="h-4 w-4" />
                    Open github.com/login/device
                  </a>
                </div>
                <p className="text-xs text-[#5C6370]">
                  Waiting for authorization — this screen updates automatically once you approve on GitHub.
                </p>
              </div>
            )}

            {/* Repo scoping explanation + fine-grained PAT alternative */}
            <div className="space-y-4 border border-[#E3E0D8] bg-[#F5F3EE] p-5">
              <div>
                <h3 className="text-sm font-semibold text-[#1B1E24]">
                  How to limit access to only the repos you choose
                </h3>
                <p className="mt-1.5 text-xs leading-5 text-[#525866]">
                  The <span className="font-mono">gh auth login</span> device flow issues a classic OAuth token with <span className="font-mono">repo</span> scope, which grants access to <strong>all</strong> repositories your account can access. To restrict Redline to specific repositories only:
                </p>
                <ol className="mt-2 list-decimal space-y-1 pl-5 text-xs leading-5 text-[#525866]">
                  <li>Open GitHub → Settings → Developer settings → Personal access tokens → <strong>Fine-grained tokens</strong>.</li>
                  <li>Under <strong>Repository access</strong>, select <strong>Only select repositories</strong> and pick the repos you want agents to use.</li>
                  <li>Under <strong>Repository permissions</strong>, grant <strong>Contents: Read and write</strong> (and optionally <strong>Pull requests: Read and write</strong>). Metadata (Read) is added automatically.</li>
                  <li>Set <span className="font-mono">GH_TOKEN</span> in your VPS <span className="font-mono">.env</span> (recommended by GitHub CLI docs) or paste the token below.</li>
                </ol>
              </div>

              {!ghStatus.connected && (
                <form onSubmit={handleConnectGitHubToken} className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <div className="flex-1">
                    <label htmlFor="gh-pat-input" className="block text-xs font-medium text-[#525866]">
                      Or connect with a fine-grained token
                    </label>
                    <input
                      id="gh-pat-input"
                      type="password"
                      value={ghTokenInput}
                      onChange={(e) => setGhTokenInput(e.target.value)}
                      placeholder="github_pat_..."
                      autoComplete="off"
                      spellCheck={false}
                      className="mt-1.5 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 font-mono text-sm text-[#1B1E24] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={savingGhToken}
                    className="min-h-[48px] whitespace-nowrap border border-[#1B1E24] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#FCFBF8]/80 disabled:opacity-50"
                  >
                    {savingGhToken ? 'Connecting...' : 'Use token'}
                  </button>
                </form>
              )}
            </div>
          </div>
        ) : null}
      </section>

      {/* Provider API Keys */}
      <section aria-label="Model provider API keys" className="card scroll-mt-24 space-y-6 p-5 sm:p-6">
        <div>
          <h2 className="text-base font-semibold text-[#1B1E24]">OpenCode provider API keys</h2>
          <p className="mt-1 text-sm text-[#525866]">
            Keys are encrypted with AES-256-GCM before saving to disk and are never returned to the browser.
          </p>
        </div>

        {loading ? (
          <div className="h-24 animate-pulse border border-[#E3E0D8] bg-[#F5F3EE]" />
        ) : loadError ? (
          <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
            {loadError}
          </p>
        ) : settings && settings.providerKeys.length > 0 ? (
          <div className="overflow-x-auto border border-[#E3E0D8]">
            <table className="w-full min-w-[520px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#E3E0D8] bg-[#F5F3EE] text-xs font-medium text-[#525866]">
                  <th className="px-5 py-3">Provider</th>
                  <th className="px-5 py-3">Stored key</th>
                  <th className="px-5 py-3">Updated</th>
                  <th className="px-5 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E3E0D8]">
                {settings.providerKeys.map((entry) => (
                  <tr key={entry.providerId} className="bg-[#FCFBF8]">
                    <td className="px-5 py-3.5 font-mono text-sm font-medium text-[#1B1E24]">
                      {entry.providerId}
                    </td>
                    <td className="px-5 py-3.5 font-mono text-xs text-[#525866]">{entry.hint}</td>
                    <td className="px-5 py-3.5 text-xs text-[#525866] tabular-nums">
                      {formatRelativeDate(entry.updatedAt)}
                    </td>
                    <td className="px-5 py-3.5 text-right">
                      <button
                        type="button"
                        onClick={() => {
                          setRemoveKeyError(null);
                          setRemoveKeyTarget(entry);
                        }}
                        className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-[#FCFBF8] px-4 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="border border-[#E3E0D8] bg-[#F5F3EE] p-5 text-sm text-[#525866]">
            No provider API keys saved yet. Add one below to send prompts through OpenCode.
          </div>
        )}

        <form onSubmit={handleSaveProviderKey} className="max-w-lg space-y-4" noValidate>
          <div>
            <label htmlFor="provider-select" className="block text-sm font-medium text-[#1B1E24]">
              Provider
            </label>
            <select
              id="provider-select"
              value={selectedProvider}
              onChange={(event) => setSelectedProvider(event.target.value)}
              className="mt-2 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 text-sm text-[#1B1E24] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
            >
              {COMMON_PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          {selectedProvider === 'custom' && (
            <div>
              <label htmlFor="custom-provider-id" className="block text-sm font-medium text-[#1B1E24]">
                Custom provider ID
              </label>
              <input
                id="custom-provider-id"
                type="text"
                value={customProviderId}
                onChange={(event) => setCustomProviderId(event.target.value)}
                placeholder="deepseek"
                autoComplete="off"
                spellCheck={false}
                className="mt-2 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 font-mono text-sm text-[#1B1E24] placeholder:text-[#5C6370] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
              />
            </div>
          )}

          <div>
            <label htmlFor="provider-api-key" className="block text-sm font-medium text-[#1B1E24]">
              API key
            </label>
            <input
              id="provider-api-key"
              type="password"
              value={apiKeyInput}
              onChange={(event) => setApiKeyInput(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste API key"
              className="mt-2 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 font-mono text-sm text-[#1B1E24] placeholder:text-[#5C6370] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
            />
          </div>

          {keyError && (
            <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
              {keyError}
            </p>
          )}
          {keySuccess && (
            <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
              {keySuccess}
            </p>
          )}

          <button
            type="submit"
            disabled={savingKey}
            className="min-h-[48px] whitespace-nowrap border border-[#1B1E24] bg-[#1B1E24] px-6 text-sm font-medium text-white transition-colors hover:bg-[#17191E] disabled:opacity-60"
          >
            {savingKey ? 'Saving key...' : 'Save API key'}
          </button>
        </form>
      </section>

      {/* Model per Agent */}
      <section aria-label="Model per agent" className="card scroll-mt-24 space-y-8 p-5 sm:p-6">
        <div>
          <h2 className="text-base font-semibold text-[#1B1E24]">Model per agent (optional)</h2>
          <p className="mt-1 text-sm text-[#525866]">
            Configure each agent independently. Leave blank to use the agent&apos;s own default model.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
          <form onSubmit={handleSaveModel} className="space-y-4 border border-[#E3E0D8] bg-[#FCFBF8] p-5" noValidate>
            <h3 className="text-sm font-semibold text-[#1B1E24]">OpenCode model</h3>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="model-provider-id" className="block text-xs font-medium text-[#525866]">
                  Provider ID
                </label>
                <input
                  id="model-provider-id"
                  type="text"
                  value={modelProviderId}
                  onChange={(event) => setModelProviderId(event.target.value)}
                  placeholder="anthropic"
                  spellCheck={false}
                  className="mt-1.5 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 font-mono text-sm text-[#1B1E24] placeholder:text-[#5C6370] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
                />
              </div>
              <div>
                <label htmlFor="model-id" className="block text-xs font-medium text-[#525866]">
                  Model ID
                </label>
                <input
                  id="model-id"
                  type="text"
                  value={modelId}
                  onChange={(event) => setModelId(event.target.value)}
                  placeholder="model ID"
                  spellCheck={false}
                  className="mt-1.5 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 font-mono text-sm text-[#1B1E24] placeholder:text-[#5C6370] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
                />
              </div>
            </div>
            {modelError && (
              <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
                {modelError}
              </p>
            )}
            {modelMessage && (
              <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
                {modelMessage}
              </p>
            )}
            <button
              type="submit"
              disabled={savingModel}
              className="min-h-[48px] whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#F5F3EE] disabled:opacity-60"
            >
              {savingModel ? 'Saving...' : 'Save OpenCode model'}
            </button>
          </form>

          <form onSubmit={handleSaveAgyModel} className="space-y-4 border border-[#E3E0D8] bg-[#FCFBF8] p-5" noValidate>
            <h3 className="text-sm font-semibold text-[#1B1E24]">Antigravity (agy) model</h3>
            <div>
              <label htmlFor="agy-model-id" className="block text-xs font-medium text-[#525866]">
                Model identifier (run <span className="font-mono">agy models</span> to list available IDs)
              </label>
              <input
                id="agy-model-id"
                type="text"
                value={agyModelId}
                onChange={(event) => setAgyModelId(event.target.value)}
                placeholder="Leave blank for CLI default"
                spellCheck={false}
                className="mt-1.5 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 font-mono text-sm text-[#1B1E24] placeholder:text-[#5C6370] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
              />
            </div>
            {agyModelErr && (
              <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
                {agyModelErr}
              </p>
            )}
            {agyModelMsg && (
              <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
                {agyModelMsg}
              </p>
            )}
            <button
              type="submit"
              disabled={savingAgyModel}
              className="min-h-[48px] whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#F5F3EE] disabled:opacity-60"
            >
              {savingAgyModel ? 'Saving...' : 'Save Antigravity model'}
            </button>
          </form>

          <form onSubmit={handleSaveLiveModel} className="space-y-4 border border-[#E3E0D8] bg-[#FCFBF8] p-5 sm:col-span-2" noValidate>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-[#1B1E24]">Gemini Live voice model</h3>
              <span className="text-xs text-[#525866]">
                {settings?.liveConfigured
                  ? 'Server key ready (ephemeral tokens only)'
                  : 'Set GEMINI_API_KEY in server .env to enable voice'}
              </span>
            </div>
            <div>
              <label htmlFor="live-model-id" className="block text-xs font-medium text-[#525866]">
                Live model identifier (default <span className="font-mono">gemini-4-live</span>). Your API key stays strictly on the server; the browser only receives short-lived ephemeral tokens.
              </label>
              <input
                id="live-model-id"
                type="text"
                value={liveModelId}
                onChange={(event) => setLiveModelId(event.target.value)}
                placeholder="gemini-4-live"
                spellCheck={false}
                className="mt-1.5 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 font-mono text-sm text-[#1B1E24] placeholder:text-[#5C6370] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
              />
            </div>
            {liveModelErr && (
              <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
                {liveModelErr}
              </p>
            )}
            {liveModelMsg && (
              <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
                {liveModelMsg}
              </p>
            )}
            <button
              type="submit"
              disabled={savingLiveModel}
              className="min-h-[48px] whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#F5F3EE] disabled:opacity-60"
            >
              {savingLiveModel ? 'Saving...' : 'Save Live model'}
            </button>
          </form>
        </div>
      </section>

      {/* OpenCode Permissions (opencode.json) */}
      <section aria-label="OpenCode permissions" className="card scroll-mt-24 space-y-4 p-5 sm:p-6">
        <div>
          <h2 className="text-base font-semibold text-[#1B1E24]">OpenCode permissions</h2>
          <p className="mt-1 text-sm text-[#525866]">
            Stored in <span className="font-mono text-[#1B1E24]">{ocPermsPath}</span> under <span className="font-mono">&quot;permission&quot;</span>. Validated and backed up before every write.
          </p>
        </div>
        <form onSubmit={handleSaveOpenCodePermissions} className="space-y-4">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {(['*', 'read', 'edit', 'bash', 'glob', 'grep', 'skill', 'webfetch'] as const).map((key) => (
              <div key={key}>
                <label htmlFor={`oc-perm-${key}`} className="block font-mono text-xs font-medium text-[#525866]">
                  {key}
                </label>
                <select
                  id={`oc-perm-${key}`}
                  value={ocPerms[key] || ''}
                  onChange={(e) => {
                    const val = e.target.value as '' | 'allow' | 'ask' | 'deny';
                    setOcPerms((prev) => {
                      const next = { ...prev };
                      if (!val) delete next[key];
                      else next[key] = val;
                      return next;
                    });
                  }}
                  className="mt-1.5 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-3 text-sm text-[#1B1E24] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
                >
                  <option value="">Default</option>
                  <option value="allow">allow</option>
                  <option value="ask">ask</option>
                  <option value="deny">deny</option>
                </select>
              </div>
            ))}
          </div>
          {ocPermsErr && (
            <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
              {ocPermsErr}
            </p>
          )}
          {ocPermsMsg && (
            <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
              {ocPermsMsg}
            </p>
          )}
          <button
            type="submit"
            disabled={savingOcPerms}
            className="min-h-[48px] border border-[#1B1E24] bg-[#1B1E24] px-5 text-sm font-medium text-white hover:bg-[#17191E] disabled:opacity-50"
          >
            {savingOcPerms ? 'Saving...' : 'Save OpenCode permissions'}
          </button>
        </form>
      </section>

      {/* Separate Agent Instructions */}
      <section aria-label="Agent instructions" className="card scroll-mt-24 space-y-4 p-5 sm:p-6">
        <div>
          <h2 className="text-base font-semibold text-[#1B1E24]">Global agent instructions</h2>
          <p className="mt-1 text-sm text-[#525866]">
            Each agent uses its own official global instructions file. Backed up automatically before saving.
          </p>
        </div>
        <div role="tablist" aria-label="Agent instructions tabs" className="flex border-b border-[#E3E0D8]">
          {(
            [
              { id: 'opencode', label: 'OpenCode (AGENTS.md)' },
              { id: 'agy', label: 'Antigravity (GEMINI.md)' },
            ] as const
          ).map((tab) => {
            const active = instAgent === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setInstAgent(tab.id)}
                className={`min-h-[48px] border-b-2 px-4 text-sm transition-colors ${
                  active
                    ? 'border-[#D91E2A] font-semibold text-[#1B1E24]'
                    : 'border-transparent font-medium text-[#525866] hover:text-[#1B1E24]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        {instData && (
          <p className="font-mono text-xs text-[#5C6370]">{instData.path}</p>
        )}
        {instLoading ? (
          <div className="h-36 animate-pulse border border-[#E3E0D8] bg-[#F5F3EE]" />
        ) : (
          <form onSubmit={handleSaveInstructions} className="space-y-3" noValidate>
            <textarea
              aria-label="Agent instructions markdown"
              value={instDraft}
              onChange={(e) => setInstDraft(e.target.value)}
              rows={8}
              placeholder={
                instAgent === 'opencode'
                  ? 'Add global rules for OpenCode (saved to ~/.config/opencode/AGENTS.md)...'
                  : 'Add global rules for Antigravity (saved to ~/.gemini/GEMINI.md)...'
              }
              className="w-full border border-[#8B877E] bg-[#F5F3EE] p-4 font-mono text-xs leading-5 text-[#1B1E24] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
            />
            {instErr && (
              <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
                {instErr}
              </p>
            )}
            {instMsg && (
              <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
                {instMsg}
              </p>
            )}
            <button
              type="submit"
              disabled={savingInst}
              className="min-h-[48px] border border-[#8B877E] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE] disabled:opacity-50"
            >
              {savingInst ? 'Saving...' : 'Save instructions'}
            </button>
          </form>
        )}
      </section>

      {/* Sandbox Resource Usage */}
      <section aria-label="Sandbox resource usage" className="card scroll-mt-24 space-y-4 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#1B1E24]">Resource usage</h2>
            <p className="mt-1 text-sm text-[#525866]">
              Live snapshot from <span className="font-mono text-[#1B1E24]">redline-sandbox</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadResources()}
            disabled={resourcesLoading}
            className="min-h-[48px] border border-[#8B877E] bg-[#FCFBF8] px-4 text-sm font-medium text-[#1B1E24] hover:bg-[#F5F3EE] disabled:opacity-50"
          >
            {resourcesLoading ? 'Refreshing...' : 'Refresh usage'}
          </button>
        </div>
        {resourcesErr ? (
          <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
            {resourcesErr}
          </p>
        ) : resources ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="border border-[#E3E0D8] bg-[#FCFBF8] p-4">
              <div className="text-xs text-[#5C6370]">CPU cores / load</div>
              <div className="mt-1 text-lg font-semibold text-[#1B1E24] tabular-nums">
                {resources.cpu.count} cores
              </div>
              <div className="mt-1 text-xs text-[#525866] tabular-nums">
                Load {resources.cpu.loadAvg1m} / {resources.cpu.loadAvg5m} / {resources.cpu.loadAvg15m}
              </div>
            </div>
            <div className="border border-[#E3E0D8] bg-[#FCFBF8] p-4">
              <div className="text-xs text-[#5C6370]">Memory (container / limit)</div>
              <div className="mt-1 text-lg font-semibold text-[#1B1E24] tabular-nums">
                {resources.memory.containerUsedMb !== null
                  ? `${resources.memory.containerUsedMb} MB`
                  : `${resources.memory.sandboxRssMb} MB RSS`}
              </div>
              <div className="mt-1 text-xs text-[#525866] tabular-nums">
                {resources.memory.containerLimitMb !== null
                  ? `Limit ${resources.memory.containerLimitMb} MB`
                  : `Host free ${resources.memory.hostFreeMb} / ${resources.memory.hostTotalMb} MB`}
              </div>
            </div>
            <div className="border border-[#E3E0D8] bg-[#FCFBF8] p-4">
              <div className="text-xs text-[#5C6370]">/workspace disk</div>
              <div className="mt-1 text-lg font-semibold text-[#1B1E24] tabular-nums">
                {resources.disk.usedMb !== null && resources.disk.totalMb !== null
                  ? `${(resources.disk.usedMb / 1024).toFixed(1)} / ${(resources.disk.totalMb / 1024).toFixed(1)} GB`
                  : 'Unavailable'}
              </div>
              <div className="mt-1 text-xs text-[#525866] tabular-nums">
                {resources.disk.freeMb !== null
                  ? `${(resources.disk.freeMb / 1024).toFixed(1)} GB free`
                  : 'No statfs data'}
              </div>
            </div>
            <div className="border border-[#E3E0D8] bg-[#FCFBF8] p-4">
              <div className="text-xs text-[#5C6370]">Processes &amp; uptime</div>
              <div className="mt-1 text-lg font-semibold text-[#1B1E24] tabular-nums">
                {formatUptime(resources.uptimeSeconds)}
              </div>
              <div className="mt-1 text-xs text-[#525866] tabular-nums">
                Dev servers: {resources.processes.runningDevServers} · Active agy runs: {resources.processes.activeAgyRuns}
              </div>
            </div>
          </div>
        ) : (
          <div className="h-24 animate-pulse border border-[#E3E0D8] bg-[#F5F3EE]" />
        )}
      </section>

      {/* Account & Password */}
      <section id="section-security" aria-label="Account security" className="card scroll-mt-24 space-y-6 p-5 sm:p-6">
        <h2 className="text-base font-semibold text-[#1B1E24]">Password &amp; sessions</h2>
        <dl className="mt-4 divide-y divide-[#E3E0D8] border border-[#E3E0D8] bg-[#FCFBF8] text-sm">
          <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
            <dt className="text-[#525866]">Password source</dt>
            <dd className="text-[#1B1E24]">
              {isEnvManaged ? 'REDLINE_ADMIN_PASSWORD env var' : 'Local server store (scrypt)'}
            </dd>
          </div>
          <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
            <dt className="text-[#525866]">Active sessions</dt>
            <dd className="text-[#1B1E24] tabular-nums">{authStatus.activeSessionCount ?? 1}</dd>
          </div>
          {settings && (
            <div className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:justify-between">
              <dt className="text-[#525866]">Key encryption source</dt>
              <dd className="font-mono text-xs text-[#1B1E24]">{settings.encryptionKeySource}</dd>
            </div>
          )}
        </dl>

        {!isEnvManaged && (
          <form onSubmit={handleChangePassword} className="mt-6 max-w-lg space-y-4" noValidate>
            <div>
              <label htmlFor="current-password" className="block text-sm font-medium text-[#1B1E24]">
                Current password
              </label>
              <input
                id="current-password"
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                className="mt-2 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 text-base text-[#1B1E24] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
              />
            </div>

            <div>
              <label htmlFor="new-password" className="block text-sm font-medium text-[#1B1E24]">
                New password
              </label>
              <input
                id="new-password"
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                placeholder="Minimum 10 characters"
                className="mt-2 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 text-base text-[#1B1E24] placeholder:text-[#5C6370] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
              />
            </div>

            <div>
              <label htmlFor="confirm-new-password" className="block text-sm font-medium text-[#1B1E24]">
                Confirm new password
              </label>
              <input
                id="confirm-new-password"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                className="mt-2 min-h-[48px] w-full border border-[#8B877E] bg-[#FCFBF8] px-4 text-base text-[#1B1E24] focus:border-[#D91E2A] focus:outline-none focus:ring-4 focus:ring-[#D91E2A]/10 focus:ring-4 focus:ring-[#D91E2A]/10"
              />
            </div>

            {pwError && (
              <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#B91C1C]">
                {pwError}
              </p>
            )}
            {pwSuccess && (
              <p className="border border-[#8B877E] bg-[#F5F3EE] px-4 py-3 text-sm text-[#1B1E24]">
                {pwSuccess}
              </p>
            )}

            <button
              type="submit"
              disabled={savingPassword}
              className="min-h-[48px] whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#F5F3EE] disabled:opacity-60"
            >
              {savingPassword ? 'Updating...' : 'Update password'}
            </button>
          </form>
        )}

        <div className="mt-8 flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => setConfirmSignOutOpen(true)}
            className="min-h-[48px] whitespace-nowrap border border-[#8B877E] bg-[#FCFBF8] px-5 text-sm font-medium text-[#1B1E24] transition-colors hover:bg-[#F5F3EE]"
          >
            Sign out
          </button>
          <button
            type="button"
            onClick={() => {
              setRevokeError(null);
              setConfirmRevokeOpen(true);
            }}
            className="min-h-[48px] whitespace-nowrap border border-[#D91E2A] bg-[#FCFBF8] px-5 text-sm font-medium text-[#D91E2A] transition-colors hover:bg-[#D91E2A]/5"
          >
            Revoke all sessions
          </button>
        </div>
      </section>

      <ConfirmDialog
        open={confirmLogoutAgyOpen}
        title="Log out of Google Antigravity?"
        description="This runs agy logout in redline-sandbox and removes cached Google OAuth credentials."
        confirmLabel="Log out"
        busy={loggingOutAgy}
        onCancel={() => {
          if (!loggingOutAgy) setConfirmLogoutAgyOpen(false);
        }}
        onConfirm={handleConfirmLogoutAgy}
      />

      <ConfirmDialog
        open={Boolean(removeKeyTarget)}
        title={`Remove ${removeKeyTarget?.providerId || ''} API key?`}
        description="The encrypted key will be deleted from /data and cleared from OpenCode in the sandbox."
        confirmLabel="Remove key"
        busy={removingKey}
        error={removeKeyError}
        onCancel={() => {
          if (!removingKey) {
            setRemoveKeyTarget(null);
            setRemoveKeyError(null);
          }
        }}
        onConfirm={handleConfirmRemoveKey}
      />

      <ConfirmDialog
        open={confirmSignOutOpen}
        title="Sign out of Redline?"
        description="Your current session cookie will be cleared and invalidated on the server."
        confirmLabel="Sign out"
        busy={signingOut}
        onCancel={() => {
          if (!signingOut) setConfirmSignOutOpen(false);
        }}
        onConfirm={async () => {
          setSigningOut(true);
          try {
            await onSignOut();
          } finally {
            setSigningOut(false);
          }
        }}
      />

      <ConfirmDialog
        open={confirmRevokeOpen}
        title="Revoke all active sessions?"
        description="Every open browser session, including this one, will be signed out immediately."
        confirmLabel="Revoke all sessions"
        busy={revoking}
        error={revokeError}
        onCancel={() => {
          if (!revoking) {
            setConfirmRevokeOpen(false);
            setRevokeError(null);
          }
        }}
        onConfirm={async () => {
          setRevoking(true);
          setRevokeError(null);
          try {
            await onRevokeAll();
          } catch (err) {
            const apiErr = err as ApiError;
            setRevokeError(apiErr.error || 'Failed to revoke sessions.');
            setRevoking(false);
          }
        }}
      />

      <ConfirmDialog
        open={confirmLogoutGhOpen}
        title="Disconnect GitHub?"
        description="This runs gh auth logout inside redline-sandbox and removes saved GitHub credentials from /home/node/.config/gh. Cloned repositories in /workspace are not deleted."
        confirmLabel="Log out"
        busy={loggingOutGh}
        onCancel={() => {
          if (!loggingOutGh) setConfirmLogoutGhOpen(false);
        }}
        onConfirm={handleConfirmLogoutGitHub}
      />
    </div>
  );
}
