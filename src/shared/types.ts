export type NavSection = 'chat' | 'projects' | 'preview' | 'git' | 'extensions' | 'settings' | 'system';

export type AgentKind = 'opencode' | 'agy';

export interface AuthStatus {
  initialized: boolean;
  authenticated: boolean;
  passwordSource: 'env' | 'local' | 'none';
  activeSessionCount?: number;
  passwordUpdatedAt?: string | null;
  sessionExpiresAt?: string | null;
  sandboxConfigured: boolean;
}

export interface DirectoryStatus {
  path: string;
  exists: boolean;
  writable: boolean;
  entries: number | null;
}

export interface ToolCheck {
  installed: boolean;
  version: string | null;
  error: string | null;
}

export interface SandboxHealth {
  status: string;
  service: string;
  checkedAt: string;
  uptimeSeconds: number;
  runtime: {
    nodeVersion: string;
    platform: string;
    arch: string;
    uid: number | null;
    gid: number | null;
    nonRoot: boolean | null;
    memoryRssMb: number;
    cpuCount: number;
  };
  workspace: DirectoryStatus & {
    projectCount: number;
  };
  tools: {
    opencode: ToolCheck;
    agy: ToolCheck;
    git: ToolCheck;
    gh: ToolCheck;
    node: ToolCheck;
    python3: ToolCheck;
  };
  opencodeServer: {
    running: boolean;
    passwordConfigured: boolean;
    startedAt: string | null;
    restartCount: number;
    lastError: string | null;
    configDir: DirectoryStatus;
    dataDir: DirectoryStatus;
    docReachable: boolean;
    openapiVersion: string | null;
    pathCount: number;
  };
}

export interface AgyPermissionsConfig {
  mode: 'plan' | 'accept-edits' | 'auto';
  allowShellInWorkspace: boolean;
  workspaceAllowRules: string[];
}

export interface AgyHelpFlags {
  checked: boolean;
  hasPrintFlag: boolean;
  hasStreamJson: boolean;
  hasConversationFlag: boolean;
  hasContinueFlag: boolean;
  hasModeFlag: boolean;
  hasNoBrowserFlag: boolean;
  hasLogoutSubcommand: boolean;
  excerpt: string;
}

export interface AgyStatus {
  installed: boolean;
  version: string | null;
  checkError: string | null;
  signedIn: boolean;
  statusExitCode: number | null;
  statusNote: string | null;
  geminiDir: DirectoryStatus;
  configDir: DirectoryStatus;
  persistedFiles: Array<{ path: string; size: number; modifiedAt: string }>;
  tokenCandidates: string[];
  hasDbusSession: boolean;
  keyringWarning: string | null;
  helpFlags: AgyHelpFlags;
  permissions: AgyPermissionsConfig;
  loginFlow: {
    status: 'idle' | 'starting' | 'waiting_for_code' | 'verifying' | 'succeeded' | 'error';
    authUrl: string | null;
    error: string | null;
    startedAt: string | null;
  };
}

export interface OpenApiDocSummary {
  reachable: boolean;
  checkedAt: string;
  openapiVersion: string | null;
  title: string | null;
  pathCount: number;
  endpoints: {
    listSessions: boolean;
    createSession: boolean;
    getMessages: boolean;
    promptAsync: boolean;
    promptSync: boolean;
    abortSession: boolean;
    eventStream: boolean;
    globalEventStream: boolean;
    setAuth: boolean;
    listProviders: boolean;
  };
  samplePaths: string[];
  error: string | null;
}

export interface ProjectEntry {
  name: string;
  path: string;
  modifiedAt: string;
  entryCount: number;
}

export interface ProjectsResponse {
  workspacePath: string;
  projects: ProjectEntry[];
}

export interface ProjectFileEntry {
  path: string;
  type: 'file' | 'dir';
  size: number;
  modifiedAt: string;
}

export interface ProjectFilesResponse {
  project: string;
  path: string;
  files: ProjectFileEntry[];
}

export interface ProviderKeySummary {
  providerId: string;
  configured: boolean;
  hint: string;
  updatedAt: string;
}

export interface DefaultModelPreference {
  providerID: string;
  modelID: string;
}

export interface AgentModelsPreference {
  opencode: {
    providerID: string;
    modelID: string;
  };
  agy: {
    modelID: string;
  };
}

export interface SettingsResponse {
  providerKeys: ProviderKeySummary[];
  defaultAgent: AgentKind;
  agentModels: AgentModelsPreference;
  defaultModel: DefaultModelPreference;
  liveModel: string;
  liveConfigured: boolean;
  encryptionKeySource: string;
}

export interface LiveTokenResponse {
  token: string;
  model: string;
  wsUrl: string;
  expiresAt: string;
  project: string;
  agent: AgentKind;
}

export interface ToolEvent {
  id: string;
  tool: string;
  status: string;
  title?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolEvent[];
  status: 'streaming' | 'done' | 'stopped' | 'error';
  error?: string | null;
  createdAt: string;
}

export interface ChatSessionSummary {
  id: string;
  agent: AgentKind;
  opencodeSessionId: string;
  agentSessionId: string;
  project: string;
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatSessionDetail {
  id: string;
  agent: AgentKind;
  opencodeSessionId: string;
  agentSessionId: string;
  project: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

export type ChatMode = 'opencode' | 'agy' | 'group';

export type GroupSpeaker = 'user' | 'opencode' | 'agy';

export interface GroupMessage {
  id: string;
  speaker: GroupSpeaker;
  role: 'topic' | 'moderator' | 'reply';
  text: string;
  turnNumber: number | null;
  worktreeBranch: string | null;
  status: 'streaming' | 'done' | 'stopped' | 'error';
  error: string | null;
  createdAt: string;
}

export interface GroupSessionSummary {
  id: string;
  project: string;
  topic: string;
  turnLimit: number;
  turnsCompleted: number;
  moderatorMode: boolean;
  allowEditing: boolean;
  status: 'idle' | 'running' | 'paused' | 'stopped' | 'completed' | 'error';
  lastError: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface GroupSessionDetail extends Omit<GroupSessionSummary, 'messageCount'> {
  messages: GroupMessage[];
}

export type DevServerStatus = 'starting' | 'running' | 'stopped' | 'error';

export interface DevServerSummary {
  project: string;
  status: DevServerStatus;
  port: number;
  pid: number | null;
  command: string;
  detectedFramework: string;
  allowedHosts: string[];
  startedAt: string;
  stoppedAt: string | null;
  exitCode: number | null;
  error: string | null;
  logCount: number;
}

export interface DevServersResponse {
  servers: DevServerSummary[];
  allowedHosts: string[];
  previewDomain: string | null;
}

export interface DevServerLogEntry {
  seq: number;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  timestamp: string;
}

export interface DevServerLogsResponse {
  project: string;
  server: DevServerSummary | null;
  suggestedCommand: string | null;
  detectedFramework: string;
  logs: DevServerLogEntry[];
}

export interface PreviewConfigResponse {
  configured: boolean;
  previewHost: string | null;
  previewOrigin: string | null;
  redlineHost: string | null;
  isolatedOrigin: boolean;
  activePreviewSessionCount: number;
  reason: string | null;
}

export interface PreviewTicketResponse {
  authUrl: string;
  previewOrigin: string;
  project: string;
  expiresAt: string;
}

export interface GitHubStatus {
  installed: boolean;
  version: string | null;
  connected: boolean;
  username: string | null;
  authSource: 'env_token' | 'hosts_file' | 'none';
  scopes: string[];
  gitHelperConfigured: boolean;
  configPath: string;
  error: string | null;
  deviceFlow: {
    status: 'idle' | 'starting' | 'waiting_for_device' | 'succeeded' | 'error';
    userCode: string | null;
    verificationUrl: string | null;
    error: string | null;
    startedAt: string | null;
  };
}

export type WorktreeTarget = 'main' | 'opencode' | 'agy';

export interface GitBranchEntry {
  name: string;
  isCurrent: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
}

export interface GitWorktreeEntry {
  target: WorktreeTarget;
  label: string;
  path: string;
  branch: string;
  exists: boolean;
  dirtyCount: number;
  conflictCount: number;
  headShort: string | null;
}

export interface GitFileStatus {
  path: string;
  indexStatus: string;
  workTreeStatus: string;
  isConflict: boolean;
  isUntracked: boolean;
  isStaged: boolean;
}

export interface GitStatusResponse {
  project: string;
  isRepo: boolean;
  hasCommits: boolean;
  branch: string | null;
  branches: GitBranchEntry[];
  worktrees: GitWorktreeEntry[];
  files: GitFileStatus[];
  hasConflicts: boolean;
  conflicts: string[];
  mergeInProgress: boolean;
  remotes: Array<{ name: string; url: string }>;
  activeWorktree: WorktreeTarget;
  error?: string;
}

export interface GitDiffResponse {
  project: string;
  mode: 'working' | 'branch';
  worktree: WorktreeTarget;
  base: string | null;
  target: string | null;
  stat: string;
  diff: string;
  truncated: boolean;
}

export interface ConfigBackupEntry {
  name: string;
  size: number;
  createdAt: string;
}

export interface AgentInstructionsResponse {
  agent: AgentKind;
  path: string;
  exists: boolean;
  content: string;
  size: number;
  modifiedAt: string | null;
  backups: ConfigBackupEntry[];
}

export interface AgentConfigFileResponse {
  agent: AgentKind;
  path: string;
  exists: boolean;
  content: string;
  validJson: boolean;
  validationError: string | null;
  backups: ConfigBackupEntry[];
}

export interface OpenCodePermissionRule {
  '*'?: 'allow' | 'ask' | 'deny';
  read?: 'allow' | 'ask' | 'deny';
  edit?: 'allow' | 'ask' | 'deny';
  glob?: 'allow' | 'ask' | 'deny';
  grep?: 'allow' | 'ask' | 'deny';
  bash?: 'allow' | 'ask' | 'deny';
  skill?: 'allow' | 'ask' | 'deny';
  webfetch?: 'allow' | 'ask' | 'deny';
}

export interface OpenCodePermissionsResponse {
  path: string;
  permissions: OpenCodePermissionRule;
  backups: ConfigBackupEntry[];
}

export interface ResourceUsageResponse {
  checkedAt: string;
  uptimeSeconds: number;
  cpu: {
    count: number;
    loadAvg1m: number;
    loadAvg5m: number;
    loadAvg15m: number;
  };
  memory: {
    sandboxRssMb: number;
    sandboxHeapUsedMb: number;
    containerUsedMb: number | null;
    containerLimitMb: number | null;
    hostTotalMb: number;
    hostFreeMb: number;
  };
  disk: {
    workspacePath: string;
    totalMb: number | null;
    usedMb: number | null;
    freeMb: number | null;
  };
  processes: {
    opencodeRunning: boolean;
    activeAgyRuns: number;
    runningDevServers: number;
  };
}

export interface SkillEntry {
  id: string;
  agent: AgentKind;
  name: string;
  description: string;
  path: string;
  hasScripts: boolean;
  extraFiles: string[];
  size: number;
  modifiedAt: string;
}

export interface SkillDetailResponse extends SkillEntry {
  content: string;
}

export interface PluginEntry {
  id: string;
  agent: AgentKind;
  name: string;
  source: 'local_file' | 'config_package' | 'plugin_dir';
  pathOrSpec: string;
  description: string;
  hasExecutableCode: boolean;
  size: number | null;
  modifiedAt: string | null;
}

export interface PluginDetailResponse extends PluginEntry {
  content: string;
}

export interface AgentExtensionsResponse {
  agent: AgentKind;
  configDir: string;
  configFile: string;
  instructionsFile: string;
  skillsDir: string;
  pluginsDir: string;
  skills: SkillEntry[];
  plugins: PluginEntry[];
  backups: ConfigBackupEntry[];
}

export interface ApiError {
  code?: string;
  error: string;
  status: number;
}
