import { useCallback, useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { AlertTriangle, Eye, Plus, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react';
import { apiRequest, formatBytes, formatRelativeDate } from '../lib/api';
import type {
  AgentConfigFileResponse,
  AgentExtensionsResponse,
  AgentKind,
  ApiError,
  PluginDetailResponse,
  PluginEntry,
  SkillDetailResponse,
  SkillEntry,
} from '../shared/types';
import { ConfirmDialog } from './ConfirmDialog';

interface ExtensionsViewProps {
  onUnauthorized: () => void;
}

const DEFAULT_SKILL_TEMPLATE = (id: string) => `---
name: ${id || 'my-skill'}
description: Describe when the agent should load and use this skill.
---

# ${id || 'My Skill'}

Provide concise, actionable instructions for the agent here.
`;

const DEFAULT_OC_PLUGIN_TEMPLATE = `export default async function myPlugin() {
  return {};
}
`;

const DEFAULT_AGY_PLUGIN_MANIFEST = (id: string) =>
  JSON.stringify(
    {
      name: id || 'my-plugin',
      version: '0.1.0',
      description: 'Describe what this Antigravity plugin bundle provides.',
    },
    null,
    2
  );

export function ExtensionsView({ onUnauthorized }: ExtensionsViewProps) {
  const [activeAgent, setActiveAgent] = useState<AgentKind>('opencode');
  const [data, setData] = useState<AgentExtensionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [bannerErr, setBannerErr] = useState<string | null>(null);

  // View modal (skill or plugin content)
  const [viewTitle, setViewTitle] = useState('');
  const [viewPath, setViewPath] = useState('');
  const [viewContent, setViewContent] = useState('');
  const [viewOpen, setViewOpen] = useState(false);
  const [viewLoading, setViewLoading] = useState(false);

  // Add skill modal
  const [addSkillOpen, setAddSkillOpen] = useState(false);
  const [skillId, setSkillId] = useState('');
  const [skillContent, setSkillContent] = useState(DEFAULT_SKILL_TEMPLATE(''));
  const [savingSkill, setSavingSkill] = useState(false);
  const [skillFormErr, setSkillFormErr] = useState<string | null>(null);
  const addSkillTitleId = useId();

  // Add plugin modal (with mandatory code-execution warning)
  const [addPluginOpen, setAddPluginOpen] = useState(false);
  const [ocPluginKind, setOcPluginKind] = useState<'local_file' | 'package'>('local_file');
  const [pluginFileName, setPluginFileName] = useState('');
  const [pluginPackageSpec, setPluginPackageSpec] = useState('');
  const [agyPluginId, setAgyPluginId] = useState('');
  const [pluginContent, setPluginContent] = useState(DEFAULT_OC_PLUGIN_TEMPLATE);
  const [ackCodeRisk, setAckCodeRisk] = useState(false);
  const [savingPlugin, setSavingPlugin] = useState(false);
  const [pluginFormErr, setPluginFormErr] = useState<string | null>(null);
  const addPluginTitleId = useId();

  // Delete confirmation
  const [deleteSkillTarget, setDeleteSkillTarget] = useState<SkillEntry | null>(null);
  const [deletePluginTarget, setDeletePluginTarget] = useState<PluginEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);

  // Config JSON editor with backup & validation
  const [configData, setConfigData] = useState<AgentConfigFileResponse | null>(null);
  const [configDraft, setConfigDraft] = useState('');
  const [configLoading, setConfigLoading] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configMsg, setConfigMsg] = useState<string | null>(null);
  const [configErr, setConfigErr] = useState<string | null>(null);
  const [restoringBackup, setRestoringBackup] = useState<string | null>(null);

  const agentLabel = activeAgent === 'opencode' ? 'OpenCode' : 'Antigravity';

  const loadAll = useCallback(
    async (agent: AgentKind) => {
      setLoading(true);
      setConfigLoading(true);
      setError(null);
      setConfigErr(null);
      try {
        const [extRes, cfgRes] = await Promise.all([
          apiRequest<AgentExtensionsResponse>(`/api/agents/${agent}/extensions`),
          apiRequest<AgentConfigFileResponse>(`/api/agents/${agent}/config`),
        ]);
        setData(extRes);
        setConfigData(cfgRes);
        setConfigDraft(cfgRes.content);
        if (!cfgRes.validJson && cfgRes.validationError) {
          setConfigErr(`Current file has validation issue: ${cfgRes.validationError}`);
        }
      } catch (err) {
        const apiErr = err as ApiError;
        if (apiErr.status === 401) {
          onUnauthorized();
          return;
        }
        setError(apiErr.error || `Could not load ${agent === 'opencode' ? 'OpenCode' : 'Antigravity'} extensions.`);
      } finally {
        setLoading(false);
        setConfigLoading(false);
      }
    },
    [onUnauthorized]
  );

  useEffect(() => {
    setBannerMsg(null);
    setBannerErr(null);
    setConfigMsg(null);
    setConfigErr(null);
    void loadAll(activeAgent);
  }, [activeAgent, loadAll]);

  async function handleViewSkill(skill: SkillEntry) {
    setViewOpen(true);
    setViewLoading(true);
    setViewTitle(`Skill: ${skill.name}`);
    setViewPath(skill.path);
    setViewContent('');
    try {
      const detail = await apiRequest<SkillDetailResponse>(
        `/api/agents/${activeAgent}/skills/${encodeURIComponent(skill.id)}`
      );
      setViewContent(detail.content);
    } catch (err) {
      const apiErr = err as ApiError;
      setViewContent(`Error loading skill: ${apiErr.error || 'Unknown error.'}`);
    } finally {
      setViewLoading(false);
    }
  }

  async function handleViewPlugin(plugin: PluginEntry) {
    setViewOpen(true);
    setViewLoading(true);
    setViewTitle(`Plugin: ${plugin.name}`);
    setViewPath(plugin.pathOrSpec);
    setViewContent('');
    try {
      const detail = await apiRequest<PluginDetailResponse>(
        `/api/agents/${activeAgent}/plugins/${encodeURIComponent(plugin.id)}`
      );
      setViewContent(detail.content);
    } catch (err) {
      const apiErr = err as ApiError;
      setViewContent(`Error loading plugin: ${apiErr.error || 'Unknown error.'}`);
    } finally {
      setViewLoading(false);
    }
  }

  function openAddSkillModal() {
    setSkillId('');
    setSkillContent(DEFAULT_SKILL_TEMPLATE(''));
    setSkillFormErr(null);
    setAddSkillOpen(true);
  }

  async function handleSaveSkill(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = skillId.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(id)) {
      setSkillFormErr('Skill ID must start with a lowercase letter or number (lowercase, numbers, dots, underscores, hyphens).');
      return;
    }
    setSavingSkill(true);
    setSkillFormErr(null);
    try {
      await apiRequest(`/api/agents/${activeAgent}/skills`, {
        method: 'POST',
        body: { id, content: skillContent },
      });
      setAddSkillOpen(false);
      setBannerErr(null);
      setBannerMsg(`Saved ${agentLabel} skill "${id}" into its official skills directory.`);
      await loadAll(activeAgent);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setSkillFormErr(apiErr.error || 'Failed to save skill.');
    } finally {
      setSavingSkill(false);
    }
  }

  function openAddPluginModal() {
    setOcPluginKind('local_file');
    setPluginFileName('');
    setPluginPackageSpec('');
    setAgyPluginId('');
    setPluginContent(
      activeAgent === 'opencode' ? DEFAULT_OC_PLUGIN_TEMPLATE : DEFAULT_AGY_PLUGIN_MANIFEST('')
    );
    setAckCodeRisk(false);
    setPluginFormErr(null);
    setAddPluginOpen(true);
  }

  async function handleSavePlugin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ackCodeRisk) {
      setPluginFormErr('Confirm that you trust this plugin and understand it can execute code inside redline-sandbox.');
      return;
    }
    setSavingPlugin(true);
    setPluginFormErr(null);
    try {
      const body =
        activeAgent === 'opencode'
          ? ocPluginKind === 'package'
            ? { kind: 'package', packageSpec: pluginPackageSpec.trim(), confirmCodeExecution: true }
            : { kind: 'local_file', fileName: pluginFileName.trim(), content: pluginContent, confirmCodeExecution: true }
          : { id: agyPluginId.trim().toLowerCase(), content: pluginContent, confirmCodeExecution: true };

      await apiRequest(`/api/agents/${activeAgent}/plugins`, {
        method: 'POST',
        body,
      });
      setAddPluginOpen(false);
      setBannerErr(null);
      setBannerMsg(`Added ${agentLabel} plugin. Restart or start a new session if the agent caches plugins.`);
      await loadAll(activeAgent);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setPluginFormErr(apiErr.error || 'Failed to add plugin.');
    } finally {
      setSavingPlugin(false);
    }
  }

  async function handleConfirmDeleteSkill() {
    if (!deleteSkillTarget) return;
    setDeleting(true);
    setDeleteErr(null);
    try {
      await apiRequest(
        `/api/agents/${activeAgent}/skills/${encodeURIComponent(deleteSkillTarget.id)}`,
        { method: 'DELETE' }
      );
      setBannerErr(null);
      setBannerMsg(`Removed ${agentLabel} skill "${deleteSkillTarget.id}" (backup saved).`);
      setDeleteSkillTarget(null);
      await loadAll(activeAgent);
    } catch (err) {
      const apiErr = err as ApiError;
      setDeleteErr(apiErr.error || 'Could not remove skill.');
    } finally {
      setDeleting(false);
    }
  }

  async function handleConfirmDeletePlugin() {
    if (!deletePluginTarget) return;
    setDeleting(true);
    setDeleteErr(null);
    try {
      await apiRequest(
        `/api/agents/${activeAgent}/plugins/${encodeURIComponent(deletePluginTarget.id)}`,
        { method: 'DELETE' }
      );
      setBannerErr(null);
      setBannerMsg(`Removed ${agentLabel} plugin "${deletePluginTarget.name}" (backup saved).`);
      setDeletePluginTarget(null);
      await loadAll(activeAgent);
    } catch (err) {
      const apiErr = err as ApiError;
      setDeleteErr(apiErr.error || 'Could not remove plugin.');
    } finally {
      setDeleting(false);
    }
  }

  async function handleSaveConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingConfig(true);
    setConfigErr(null);
    setConfigMsg(null);
    try {
      const res = await apiRequest<AgentConfigFileResponse & { backupCreated?: string | null }>(
        `/api/agents/${activeAgent}/config`,
        {
          method: 'PUT',
          body: { content: configDraft },
        }
      );
      setConfigData(res);
      setConfigDraft(res.content);
      setConfigMsg(
        res.backupCreated
          ? `Validated and saved. Previous file backed up as ${res.backupCreated}.`
          : 'Validated and saved.'
      );
      await loadAll(activeAgent);
    } catch (err) {
      const apiErr = err as ApiError;
      if (apiErr.status === 401) {
        onUnauthorized();
        return;
      }
      setConfigErr(apiErr.error || 'Config rejected by validation.');
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleRestoreBackup(backupName: string) {
    setRestoringBackup(backupName);
    setConfigErr(null);
    setConfigMsg(null);
    try {
      await apiRequest(`/api/agents/${activeAgent}/config/restore`, {
        method: 'POST',
        body: { backupName },
      });
      setConfigMsg(`Restored ${backupName} (current file was backed up first).`);
      await loadAll(activeAgent);
    } catch (err) {
      const apiErr = err as ApiError;
      setConfigErr(apiErr.error || 'Could not restore backup.');
    } finally {
      setRestoringBackup(null);
    }
  }

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col gap-4 border-b border-[#E5E7EB] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#1F2937]">Skills &amp; plugins</h1>
          <p className="mt-1 text-sm text-[#4B5563]">
            Manage each agent&apos;s official skill, plugin, and config directories separately. OpenCode and Antigravity files are never mixed.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void loadAll(activeAgent)}
            disabled={loading}
            aria-label="Refresh extensions"
            className="inline-flex min-h-[48px] min-w-[48px] items-center justify-center border border-[#D1D5DB] bg-white px-4 text-[#1F2937] hover:bg-[#F7F7F8] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={openAddPluginModal}
            className="min-h-[48px] whitespace-nowrap border border-[#1F2937] bg-white px-5 text-sm font-medium text-[#1F2937] hover:bg-[#F7F7F8]"
          >
            Add plugin
          </button>
          <button
            type="button"
            onClick={openAddSkillModal}
            className="inline-flex min-h-[48px] items-center gap-2 whitespace-nowrap bg-[#D91E2A] px-5 text-sm font-medium text-white transition-colors hover:bg-[#B91721]"
          >
            <Plus className="h-4 w-4" />
            Add skill
          </button>
        </div>
      </div>

      {/* Strictly separated agent tabs */}
      <div role="tablist" aria-label="Select agent extensions" className="flex border-b border-[#E5E7EB]">
        {(
          [
            { id: 'opencode', label: 'OpenCode', hint: '~/.config/opencode' },
            { id: 'agy', label: 'Antigravity (agy)', hint: '~/.gemini' },
          ] as const
        ).map((tab) => {
          const active = activeAgent === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveAgent(tab.id)}
              className={`min-h-[48px] border-b-2 px-5 py-3 text-left text-sm transition-colors ${
                active
                  ? 'border-[#D91E2A] font-semibold text-[#1F2937]'
                  : 'border-transparent font-medium text-[#4B5563] hover:text-[#1F2937]'
              }`}
            >
              <span>{tab.label}</span>
              <span className="ml-2 hidden font-mono text-xs text-[#6B7280] sm:inline">
                {tab.hint}
              </span>
            </button>
          );
        })}
      </div>

      {bannerErr && (
        <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]">
          {bannerErr}
        </p>
      )}
      {bannerMsg && (
        <p className="border border-[#D1D5DB] bg-[#F7F7F8] px-4 py-3 text-sm text-[#1F2937]">
          {bannerMsg}
        </p>
      )}

      {loading ? (
        <div className="space-y-4">
          <div className="h-24 animate-pulse border border-[#E5E7EB] bg-[#F7F7F8]" />
          <div className="h-36 animate-pulse border border-[#E5E7EB] bg-[#F7F7F8]" />
        </div>
      ) : error ? (
        <div role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 p-5 text-sm text-[#991B1B]">
          {error}
        </div>
      ) : data ? (
        <div className="space-y-10">
          {/* Official Paths Summary */}
          <section aria-label="Official directories" className="grid grid-cols-1 gap-4 border border-[#E5E7EB] bg-[#F7F7F8] p-5 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-xs text-[#6B7280]">Config file</div>
              <div className="mt-1 break-all font-mono text-xs text-[#1F2937]">{data.configFile}</div>
            </div>
            <div>
              <div className="text-xs text-[#6B7280]">Instructions file</div>
              <div className="mt-1 break-all font-mono text-xs text-[#1F2937]">{data.instructionsFile}</div>
            </div>
            <div>
              <div className="text-xs text-[#6B7280]">Skills folder</div>
              <div className="mt-1 break-all font-mono text-xs text-[#1F2937]">{data.skillsDir}</div>
            </div>
            <div>
              <div className="text-xs text-[#6B7280]">Plugins folder</div>
              <div className="mt-1 break-all font-mono text-xs text-[#1F2937]">{data.pluginsDir}</div>
            </div>
          </section>

          {/* Skills list */}
          <section aria-label={`${agentLabel} skills`} className="space-y-4">
            <div>
              <h2 className="text-base font-semibold text-[#1F2937]">
                {agentLabel} skills ({data.skills.length})
              </h2>
              <p className="mt-1 text-sm text-[#4B5563]">
                {activeAgent === 'opencode'
                  ? 'Loaded on demand from ~/.config/opencode/skills/<id>/SKILL.md via OpenCode’s native skill tool.'
                  : 'Discovered from ~/.gemini/config/skills/<id>/SKILL.md by Antigravity CLI (invoke with /<name> or automatically on match).'}
              </p>
            </div>

            {data.skills.length === 0 ? (
              <div className="border border-[#E5E7EB] bg-[#F7F7F8] p-6 text-sm text-[#4B5563]">
                No {agentLabel} skills installed yet. Click <strong>Add skill</strong> to create a SKILL.md entry.
              </div>
            ) : (
              <div className="overflow-x-auto border border-[#E5E7EB]">
                <table className="w-full min-w-[600px] border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#E5E7EB] bg-[#F7F7F8] text-xs font-medium text-[#4B5563]">
                      <th className="px-4 py-3">Skill</th>
                      <th className="px-4 py-3">Description</th>
                      <th className="px-4 py-3">Updated</th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E7EB]">
                    {data.skills.map((skill) => (
                      <tr key={skill.id} className="bg-white">
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-medium text-[#1F2937]">{skill.name}</div>
                          <div className="mt-0.5 font-mono text-xs text-[#6B7280]">{skill.id}</div>
                          {skill.hasScripts && (
                            <div className="mt-1 text-xs font-medium text-[#991B1B]">
                              Contains scripts — review before running
                            </div>
                          )}
                        </td>
                        <td className="max-w-md px-4 py-3.5 align-top text-xs leading-5 text-[#4B5563]">
                          {skill.description}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 align-top text-xs text-[#4B5563] tabular-nums">
                          {formatRelativeDate(skill.modifiedAt)}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => void handleViewSkill(skill)}
                              className="inline-flex min-h-[48px] items-center gap-1.5 border border-[#D1D5DB] bg-white px-3.5 text-xs font-medium text-[#1F2937] hover:bg-[#F7F7F8]"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              View
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteErr(null);
                                setDeleteSkillTarget(skill);
                              }}
                              className="inline-flex min-h-[48px] items-center gap-1.5 border border-[#D91E2A] bg-white px-3.5 text-xs font-medium text-[#D91E2A] hover:bg-[#D91E2A]/5"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Plugins list */}
          <section aria-label={`${agentLabel} plugins`} className="space-y-4 border-t border-[#E5E7EB] pt-8">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h2 className="text-base font-semibold text-[#1F2937]">
                  {agentLabel} plugins ({data.plugins.length})
                </h2>
                <p className="mt-1 text-sm text-[#4B5563]">
                  {activeAgent === 'opencode'
                    ? 'Local JS/TS modules under ~/.config/opencode/plugins/ or package specs in opencode.json "plugins".'
                    : 'Plugin bundles containing plugin.json under ~/.gemini/config/plugins/<id>/ (can bundle skills, MCP configs, or hooks).'}
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3 border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-xs leading-5 text-[#991B1B]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                Plugins can execute arbitrary code, hooks, or MCP servers inside <span className="font-mono">redline-sandbox</span> with access to <span className="font-mono">/workspace</span> and agent credentials. Only install code you have reviewed and trust.
              </p>
            </div>

            {data.plugins.length === 0 ? (
              <div className="border border-[#E5E7EB] bg-[#F7F7F8] p-6 text-sm text-[#4B5563]">
                No {agentLabel} plugins installed.
              </div>
            ) : (
              <div className="overflow-x-auto border border-[#E5E7EB]">
                <table className="w-full min-w-[600px] border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#E5E7EB] bg-[#F7F7F8] text-xs font-medium text-[#4B5563]">
                      <th className="px-4 py-3">Plugin</th>
                      <th className="px-4 py-3">Source</th>
                      <th className="px-4 py-3">Details</th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E7EB]">
                    {data.plugins.map((plugin) => (
                      <tr key={plugin.id} className="bg-white">
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-medium text-[#1F2937]">{plugin.name}</div>
                          <div className="mt-0.5 break-all font-mono text-xs text-[#6B7280]">{plugin.pathOrSpec}</div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 align-top text-xs text-[#4B5563]">
                          {plugin.source === 'local_file'
                            ? 'Local module'
                            : plugin.source === 'config_package'
                              ? 'opencode.json'
                              : 'plugin.json bundle'}
                        </td>
                        <td className="max-w-sm px-4 py-3.5 align-top text-xs leading-5 text-[#4B5563]">
                          {plugin.description}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => void handleViewPlugin(plugin)}
                              className="inline-flex min-h-[48px] items-center gap-1.5 border border-[#D1D5DB] bg-white px-3.5 text-xs font-medium text-[#1F2937] hover:bg-[#F7F7F8]"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              View
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteErr(null);
                                setDeletePluginTarget(plugin);
                              }}
                              className="inline-flex min-h-[48px] items-center gap-1.5 border border-[#D91E2A] bg-white px-3.5 text-xs font-medium text-[#D91E2A] hover:bg-[#D91E2A]/5"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Validated Config JSON Editor + Backups */}
          <section aria-label={`${agentLabel} configuration file`} className="space-y-4 border-t border-[#E5E7EB] pt-8">
            <div>
              <h2 className="text-base font-semibold text-[#1F2937]">
                {agentLabel} config file
              </h2>
              <p className="mt-1 text-sm text-[#4B5563]">
                Saved to <span className="font-mono text-[#1F2937]">{configData?.path || data.configFile}</span>. Every edit is validated before saving and the previous version is backed up automatically.
              </p>
            </div>

            {configLoading ? (
              <div className="h-44 animate-pulse border border-[#E5E7EB] bg-[#F7F7F8]" />
            ) : (
              <form onSubmit={handleSaveConfig} className="space-y-3" noValidate>
                <textarea
                  aria-label={`${agentLabel} config JSON`}
                  value={configDraft}
                  onChange={(e) => setConfigDraft(e.target.value)}
                  rows={12}
                  spellCheck={false}
                  className="w-full border border-[#D1D5DB] bg-[#FAFAFA] p-4 font-mono text-xs leading-5 text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                />
                {configErr && (
                  <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]">
                    {configErr}
                  </p>
                )}
                {configMsg && (
                  <p className="border border-[#D1D5DB] bg-[#F7F7F8] px-4 py-3 text-sm text-[#1F2937]">
                    {configMsg}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={savingConfig}
                  className="min-h-[48px] whitespace-nowrap border border-[#1F2937] bg-[#1F2937] px-5 text-sm font-medium text-white hover:bg-[#111827] disabled:opacity-50"
                >
                  {savingConfig ? 'Validating & saving...' : 'Validate & save config'}
                </button>
              </form>
            )}

            {data.backups.length > 0 && (
              <div className="space-y-2 pt-3">
                <h3 className="text-sm font-medium text-[#1F2937]">Automatic backups ({data.backups.length})</h3>
                <div className="overflow-x-auto border border-[#E5E7EB]">
                  <table className="w-full min-w-[520px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E5E7EB] bg-[#F7F7F8] font-medium text-[#4B5563]">
                        <th className="px-4 py-2.5">Backup file</th>
                        <th className="px-4 py-2.5">Size</th>
                        <th className="px-4 py-2.5">Created</th>
                        <th className="px-4 py-2.5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E7EB]">
                      {data.backups.slice(0, 8).map((b) => (
                        <tr key={b.name} className="bg-white">
                          <td className="px-4 py-2.5 font-mono text-[#1F2937]">{b.name}</td>
                          <td className="px-4 py-2.5 text-[#4B5563] tabular-nums">{formatBytes(b.size)}</td>
                          <td className="px-4 py-2.5 text-[#4B5563] tabular-nums">{formatRelativeDate(b.createdAt)}</td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => void handleRestoreBackup(b.name)}
                              disabled={restoringBackup !== null}
                              className="inline-flex min-h-[48px] items-center gap-1.5 border border-[#D1D5DB] bg-white px-3 text-xs font-medium text-[#1F2937] hover:bg-[#F7F7F8] disabled:opacity-50"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              {restoringBackup === b.name ? 'Restoring...' : 'Restore'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* View Modal */}
      {viewOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2937]/40 p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setViewOpen(false)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-2xl flex-col border border-[#E5E7EB] bg-white p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-[#1F2937]">{viewTitle}</h2>
                <p className="mt-1 break-all font-mono text-xs text-[#6B7280]">{viewPath}</p>
              </div>
              <button
                type="button"
                onClick={() => setViewOpen(false)}
                aria-label="Close viewer"
                className="-mr-2 -mt-2 flex min-h-[48px] min-w-[48px] items-center justify-center text-[#4B5563] hover:text-[#1F2937]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="mt-4 flex-1 overflow-auto border border-[#E5E7EB] bg-[#FAFAFA] p-4">
              {viewLoading ? (
                <p className="text-sm text-[#4B5563]">Loading...</p>
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-5 text-[#1F2937]">
                  {viewContent}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Add Skill Modal */}
      {addSkillOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2937]/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby={addSkillTitleId}
          onClick={() => {
            if (!savingSkill) setAddSkillOpen(false);
          }}
        >
          <div
            className="max-h-[90vh] w-full max-w-xl overflow-auto border border-[#E5E7EB] bg-white p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <h2 id={addSkillTitleId} className="text-lg font-semibold text-[#1F2937]">
                Add {agentLabel} skill
              </h2>
              <button
                type="button"
                onClick={() => setAddSkillOpen(false)}
                disabled={savingSkill}
                aria-label="Close dialog"
                className="-mr-2 -mt-2 flex min-h-[48px] min-w-[48px] items-center justify-center text-[#4B5563]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mt-1 text-xs text-[#4B5563]">
              Writes <span className="font-mono">SKILL.md</span> to <span className="font-mono">{data?.skillsDir}/&lt;id&gt;/SKILL.md</span>. Requires YAML frontmatter with <span className="font-mono">name</span> and <span className="font-mono">description</span>.
            </p>
            <form onSubmit={handleSaveSkill} className="mt-4 space-y-4" noValidate>
              <div>
                <label htmlFor="skill-id-input" className="block text-sm font-medium text-[#1F2937]">
                  Skill ID
                </label>
                <input
                  id="skill-id-input"
                  type="text"
                  value={skillId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSkillId(nextId);
                    if (skillContent === DEFAULT_SKILL_TEMPLATE(skillId)) {
                      setSkillContent(DEFAULT_SKILL_TEMPLATE(nextId));
                    }
                  }}
                  placeholder="commit-style"
                  autoComplete="off"
                  spellCheck={false}
                  className="mt-1.5 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 font-mono text-sm text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="skill-md-input" className="block text-sm font-medium text-[#1F2937]">
                  SKILL.md
                </label>
                <textarea
                  id="skill-md-input"
                  value={skillContent}
                  onChange={(e) => setSkillContent(e.target.value)}
                  rows={10}
                  spellCheck={false}
                  className="mt-1.5 w-full border border-[#D1D5DB] bg-[#FAFAFA] p-3 font-mono text-xs leading-5 text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                />
              </div>
              {skillFormErr && (
                <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]">
                  {skillFormErr}
                </p>
              )}
              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={() => setAddSkillOpen(false)}
                  disabled={savingSkill}
                  className="min-h-[48px] border border-[#D1D5DB] bg-white px-5 text-sm font-medium text-[#1F2937]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingSkill}
                  className="min-h-[48px] bg-[#D91E2A] px-5 text-sm font-medium text-white hover:bg-[#B91721] disabled:opacity-50"
                >
                  {savingSkill ? 'Saving...' : 'Save skill'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Plugin Modal (with mandatory code-execution warning) */}
      {addPluginOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1F2937]/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby={addPluginTitleId}
          onClick={() => {
            if (!savingPlugin) setAddPluginOpen(false);
          }}
        >
          <div
            className="max-h-[90vh] w-full max-w-xl overflow-auto border border-[#E5E7EB] bg-white p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <h2 id={addPluginTitleId} className="text-lg font-semibold text-[#1F2937]">
                Add {agentLabel} plugin
              </h2>
              <button
                type="button"
                onClick={() => setAddPluginOpen(false)}
                disabled={savingPlugin}
                aria-label="Close dialog"
                className="-mr-2 -mt-2 flex min-h-[48px] min-w-[48px] items-center justify-center text-[#4B5563]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div role="alert" className="mt-3 flex items-start gap-3 border border-[#D91E2A] bg-[#D91E2A]/5 p-4 text-xs leading-5 text-[#991B1B]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                <strong>Warning: this can execute code.</strong> Adding a plugin allows arbitrary JavaScript/TypeScript, hooks, or MCP servers to run inside <span className="font-mono">redline-sandbox</span> with access to your project files and agent environment.
              </p>
            </div>

            <form onSubmit={handleSavePlugin} className="mt-4 space-y-4" noValidate>
              {activeAgent === 'opencode' ? (
                <>
                  <div className="flex gap-3">
                    <button
                      type="button"
                      onClick={() => setOcPluginKind('local_file')}
                      className={`min-h-[48px] flex-1 border text-sm font-medium ${
                        ocPluginKind === 'local_file'
                          ? 'border-[#1F2937] bg-[#1F2937] text-white'
                          : 'border-[#D1D5DB] bg-white text-[#1F2937]'
                      }`}
                    >
                      Local JS/TS file
                    </button>
                    <button
                      type="button"
                      onClick={() => setOcPluginKind('package')}
                      className={`min-h-[48px] flex-1 border text-sm font-medium ${
                        ocPluginKind === 'package'
                          ? 'border-[#1F2937] bg-[#1F2937] text-white'
                          : 'border-[#D1D5DB] bg-white text-[#1F2937]'
                      }`}
                    >
                      Package in opencode.json
                    </button>
                  </div>

                  {ocPluginKind === 'package' ? (
                    <div>
                      <label htmlFor="oc-pkg-spec" className="block text-sm font-medium text-[#1F2937]">
                        Package name or path
                      </label>
                      <input
                        id="oc-pkg-spec"
                        type="text"
                        value={pluginPackageSpec}
                        onChange={(e) => setPluginPackageSpec(e.target.value)}
                        placeholder="@scope/opencode-plugin"
                        spellCheck={false}
                        className="mt-1.5 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 font-mono text-sm text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                      />
                    </div>
                  ) : (
                    <>
                      <div>
                        <label htmlFor="oc-plugin-file" className="block text-sm font-medium text-[#1F2937]">
                          Filename (.js, .mjs, .cjs, or .ts)
                        </label>
                        <input
                          id="oc-plugin-file"
                          type="text"
                          value={pluginFileName}
                          onChange={(e) => setPluginFileName(e.target.value)}
                          placeholder="my-plugin.ts"
                          spellCheck={false}
                          className="mt-1.5 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 font-mono text-sm text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                        />
                      </div>
                      <div>
                        <label htmlFor="oc-plugin-code" className="block text-sm font-medium text-[#1F2937]">
                          Module code
                        </label>
                        <textarea
                          id="oc-plugin-code"
                          value={pluginContent}
                          onChange={(e) => setPluginContent(e.target.value)}
                          rows={8}
                          spellCheck={false}
                          className="mt-1.5 w-full border border-[#D1D5DB] bg-[#FAFAFA] p-3 font-mono text-xs leading-5 text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                        />
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div>
                    <label htmlFor="agy-plugin-id" className="block text-sm font-medium text-[#1F2937]">
                      Plugin ID
                    </label>
                    <input
                      id="agy-plugin-id"
                      type="text"
                      value={agyPluginId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setAgyPluginId(nextId);
                        if (pluginContent === DEFAULT_AGY_PLUGIN_MANIFEST(agyPluginId)) {
                          setPluginContent(DEFAULT_AGY_PLUGIN_MANIFEST(nextId));
                        }
                      }}
                      placeholder="my-agy-plugin"
                      spellCheck={false}
                      className="mt-1.5 min-h-[48px] w-full border border-[#D1D5DB] bg-white px-4 font-mono text-sm text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="agy-plugin-json" className="block text-sm font-medium text-[#1F2937]">
                      plugin.json manifest
                    </label>
                    <textarea
                      id="agy-plugin-json"
                      value={pluginContent}
                      onChange={(e) => setPluginContent(e.target.value)}
                      rows={8}
                      spellCheck={false}
                      className="mt-1.5 w-full border border-[#D1D5DB] bg-[#FAFAFA] p-3 font-mono text-xs leading-5 text-[#1F2937] focus:border-[#D91E2A] focus:outline-none"
                    />
                  </div>
                </>
              )}

              <label className="flex cursor-pointer items-start gap-3 border border-[#D1D5DB] bg-[#F7F7F8] p-3.5 text-sm text-[#1F2937]">
                <input
                  type="checkbox"
                  checked={ackCodeRisk}
                  onChange={(e) => setAckCodeRisk(e.target.checked)}
                  className="mt-0.5 h-5 w-5 accent-[#D91E2A]"
                />
                <span>I understand this plugin can run code inside the sandbox and I trust its source.</span>
              </label>

              {pluginFormErr && (
                <p role="alert" className="border border-[#D91E2A]/30 bg-[#D91E2A]/5 px-4 py-3 text-sm text-[#991B1B]">
                  {pluginFormErr}
                </p>
              )}

              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={() => setAddPluginOpen(false)}
                  disabled={savingPlugin}
                  className="min-h-[48px] border border-[#D1D5DB] bg-white px-5 text-sm font-medium text-[#1F2937]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingPlugin || !ackCodeRisk}
                  className="min-h-[48px] bg-[#1F2937] px-5 text-sm font-medium text-white hover:bg-[#111827] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {savingPlugin ? 'Adding...' : 'Install plugin'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Skill Confirmation */}
      <ConfirmDialog
        open={Boolean(deleteSkillTarget)}
        title={`Remove ${agentLabel} skill "${deleteSkillTarget?.id || ''}"?`}
        description="Its SKILL.md will be backed up to the agent's .redline-backups folder before removing the skill directory."
        confirmLabel="Remove skill"
        busy={deleting}
        error={deleteErr}
        onCancel={() => {
          if (!deleting) {
            setDeleteSkillTarget(null);
            setDeleteErr(null);
          }
        }}
        onConfirm={handleConfirmDeleteSkill}
      />

      {/* Delete Plugin Confirmation */}
      <ConfirmDialog
        open={Boolean(deletePluginTarget)}
        title={`Remove ${agentLabel} plugin "${deletePluginTarget?.name || ''}"?`}
        description="The plugin file, manifest directory, or opencode.json entry will be removed after backing up the previous version."
        confirmLabel="Remove plugin"
        busy={deleting}
        error={deleteErr}
        onCancel={() => {
          if (!deleting) {
            setDeletePluginTarget(null);
            setDeleteErr(null);
          }
        }}
        onConfirm={handleConfirmDeletePlugin}
      />
    </div>
  );
}
