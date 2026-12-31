/**
 * ABOUTME: Zod schemas for Ralph TUI configuration validation.
 * Provides runtime validation with helpful error messages for config files.
 */

import { z } from 'zod';

/**
 * Subagent tracing detail level schema
 */
export const SubagentDetailLevelSchema = z.enum(['off', 'minimal', 'moderate', 'full']);

/**
 * Error handling strategy schema
 */
export const ErrorHandlingStrategySchema = z.enum(['retry', 'skip', 'abort']);

export const SandboxModeSchema = z.enum(['auto', 'bwrap', 'sandbox-exec', 'off']);

/**
 * Error handling configuration schema
 */
export const ErrorHandlingConfigSchema = z.object({
  strategy: ErrorHandlingStrategySchema.optional(),
  maxRetries: z.number().int().min(0).max(10).optional(),
  retryDelayMs: z.number().int().min(0).max(300000).optional(),
  continueOnNonZeroExit: z.boolean().optional(),
});

/**
 * Agent plugin options schema (flexible for plugin-specific settings)
 */
export const AgentOptionsSchema = z.record(z.string(), z.unknown());

/**
 * Rate limit handling configuration schema
 */
export const RateLimitHandlingConfigSchema = z.object({
  enabled: z.boolean().optional(),
  maxRetries: z.number().int().min(0).max(10).optional(),
  baseBackoffMs: z.number().int().min(0).max(300000).optional(),
  recoverPrimaryBetweenIterations: z.boolean().optional(),
});

export const SandboxConfigSchema = z.object({
  enabled: z.boolean().optional(),
  mode: SandboxModeSchema.optional(),
  network: z.boolean().optional(),
  allowPaths: z.array(z.string()).optional(),
  readOnlyPaths: z.array(z.string()).optional(),
});

/**
 * Notification sound mode schema
 */
export const NotificationSoundModeSchema = z.enum(['off', 'system', 'ralph']);

/**
 * Notifications configuration schema
 */
export const NotificationsConfigSchema = z.object({
  /** Whether desktop notifications are enabled (default: true) */
  enabled: z.boolean().optional(),
  /** Sound mode for notifications (default: 'off') */
  sound: NotificationSoundModeSchema.optional(),
});

/**
 * Parallel execution mode schema
 */
export const ParallelModeSchema = z.enum(['auto', 'always', 'never']);

/**
 * Parallel execution configuration schema
 */
export const ParallelConfigSchema = z.object({
  /** Execution mode: 'auto' analyzes dependencies, 'always' forces parallel, 'never' disables */
  mode: ParallelModeSchema.optional(),
  /** Maximum concurrent workers (default: 3) */
  maxWorkers: z.number().int().min(1).max(32).optional(),
  /** Directory for git worktrees relative to project root */
  worktreeDir: z.string().optional(),
  /** Merge directly to the current branch instead of creating a session branch */
  directMerge: z.boolean().optional(),
  /**
   * Explicit session branch name for parallel runs.
   * Maps to ParallelExecutorConfig.sessionBranchName, which is passed to
   * MergeEngine.initializeSessionBranch(explicitBranchName).
   */
  targetBranch: z.string().min(1).optional(),
});

function isValidProjectString(value: string): boolean {
  if (value.trim().length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      return false;
    }
  }
  return true;
}

function isValidAuthTokenString(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) {
      return false;
    }
  }
  return true;
}

/**
 * Conflict resolution configuration schema for parallel execution
 */
export const ConflictResolutionConfigSchema = z.object({
  /** Whether to attempt AI resolution for merge conflicts (default: true) */
  enabled: z.boolean().optional(),
  /** Timeout in milliseconds for AI resolution per file (default: 120000) */
  timeoutMs: z.number().int().min(1000).max(600000).optional(),
  /** Maximum files to attempt AI resolution on per conflict (default: 10) */
  maxFiles: z.number().int().min(1).max(100).optional(),
});

/**
 * Opt-in read-only Claude-Mem (:37777) cross-session recall configuration schema
 */
export const ClaudeMemConfigSchema = z
  .object({
    /** Enable cross-session memory recall in prompt templates (default: false) */
    enabled: z.boolean().optional(),
    /** Worker base URL (loopback-only unless allowRemote=true) */
    baseUrl: z.string().min(1).optional(),
    /** Project namespace for fail-closed isolation */
    project: z
      .string()
      .min(1)
      .refine(
        isValidProjectString,
        'Project name must be non-empty and cannot contain control characters.'
      )
      .optional(),
    /** Read-only guard: writes/saves remain disabled (default: false) */
    allowSave: z.literal(false).optional(),
    /** Allow non-loopback https:// endpoints when explicitly opted in (default: false) */
    allowRemote: z.boolean().optional(),
    /** Bounded HTTP timeout in milliseconds (100-10000, default: 1500) */
    timeoutMs: z.number().int().min(100).max(10000).optional(),
    /** Maximum recalled observations included in memoryContext (1-10, default: 4) */
    maxObservations: z.number().int().min(1).max(10).optional(),
    /** Maximum characters per recalled observation snippet (80-1000, default: 280) */
    maxSnippetChars: z.number().int().min(80).max(1000).optional(),
    /** Maximum total characters for rendered memoryContext (200-8000, default: 1600) */
    maxContextChars: z.number().int().min(200).max(8000).optional(),
    /** Optional Bearer token (printable ASCII non-whitespace; omitted from /api/health) */
    authToken: z
      .string()
      .min(1)
      .refine(
        isValidAuthTokenString,
        'authToken must contain printable ASCII non-whitespace characters only.'
      )
      .optional(),
  })
  .strict();

/**
 * Agent plugin configuration schema
 */
export const AgentPluginConfigSchema = z.object({
  name: z.string().min(1, 'Agent name is required'),
  plugin: z.string().min(1, 'Agent plugin type is required'),
  default: z.boolean().optional(),
  command: z.string().optional(),
  defaultFlags: z.array(z.string()).optional(),
  timeout: z.number().int().min(0).optional(),
  preflightTimeoutMs: z.number().int().min(1000).max(300000).optional(),
  options: AgentOptionsSchema.optional().default({}),
  fallbackAgents: z.array(z.string().min(1)).optional(),
  rateLimitHandling: RateLimitHandlingConfigSchema.optional(),
  envExclude: z.array(z.string().min(1)).optional(),
  envPassthrough: z.array(z.string().min(1)).optional(),
});

/**
 * Tracker plugin options schema (flexible for plugin-specific settings)
 */
export const TrackerOptionsSchema = z.record(z.string(), z.unknown());

/**
 * Tracker plugin configuration schema
 */
export const TrackerPluginConfigSchema = z.object({
  name: z.string().min(1, 'Tracker name is required'),
  plugin: z.string().min(1, 'Tracker plugin type is required'),
  default: z.boolean().optional(),
  options: TrackerOptionsSchema.optional().default({}),
});

/**
 * Stored configuration schema (global or project config file)
 * Both global (~/.config/ralph-tui/config.toml) and project (.ralph-tui/config.toml)
 * use this schema.
 */
export const StoredConfigSchema = z
  .object({
    // Config version for migrations (e.g., "2.0")
    configVersion: z.string().optional(),

    // Default selections
    defaultAgent: z.string().optional(),
    defaultTracker: z.string().optional(),

    // Core settings
    maxIterations: z.number().int().min(0).max(1000).optional(),
    iterationDelay: z.number().int().min(0).max(300000).optional(),
    watch: z.boolean().optional(),
    pollIntervalMs: z.number().int().min(1).optional(),
    outputDir: z.string().optional(),
    autoCommit: z.boolean().optional(),
    commitMessageTemplate: z.string().optional(),

    // Plugin configurations
    agents: z.array(AgentPluginConfigSchema).optional(),
    trackers: z.array(TrackerPluginConfigSchema).optional(),

    // Agent-specific options (shorthand for common settings)
    agent: z.string().optional(),
    model: z.string().optional(),
    agentCommand: z.string().optional(),
    /**
     * Custom command/executable path for the agent.
     *
     * Use this to route agent requests through wrapper tools like Claude Code Router (CCR)
     * or to specify a custom binary location.
     *
     * Precedence (highest to lowest):
     * 1. Agent-specific: [[agents]] command field
     * 2. Top-level: this field
     * 3. Plugin default: e.g., "claude" for Claude plugin
     *
     * @example "ccr code" - Route through Claude Code Router
     * @example "/opt/bin/my-claude" - Absolute path to custom binary
     */
    command: z
      .string()
      .refine(
        (cmd) => !/[;&|`$()]/.test(cmd),
        'Command cannot contain shell metacharacters (;&|`$()). Use a wrapper script instead.'
      )
      .optional(),
    agentOptions: AgentOptionsSchema.optional(),

    // Tracker-specific options (shorthand for common settings)
    tracker: z.string().optional(),
    trackerOptions: TrackerOptionsSchema.optional(),

    // Error handling
    errorHandling: ErrorHandlingConfigSchema.optional(),

    sandbox: SandboxConfigSchema.optional(),

    // Fallback agents (shorthand for default agent)
    fallbackAgents: z.array(z.string().min(1)).optional(),

    // Rate limit handling (shorthand for default agent)
    rateLimitHandling: RateLimitHandlingConfigSchema.optional(),

    // Environment variable exclusion (shorthand for default agent)
    envExclude: z.array(z.string().min(1)).optional(),

    // Environment variables to pass through despite matching default exclusion patterns
    envPassthrough: z.array(z.string().min(1)).optional(),

    // Preflight check timeout in milliseconds (shorthand for default agent)
    preflightTimeoutMs: z.number().int().min(1000).max(300000).optional(),

    // Custom prompt template path
    prompt_template: z.string().optional(),

    skills_dir: z.string().optional(),

    // Subagent tracing detail level
    subagentTracingDetail: SubagentDetailLevelSchema.optional(),

    // Notifications configuration
    notifications: NotificationsConfigSchema.optional(),

    // Progress file path for cross-iteration context
    progressFile: z.string().optional(),

    // Parallel execution configuration
    parallel: ParallelConfigSchema.optional(),

    // Conflict resolution configuration for parallel execution
    conflictResolution: ConflictResolutionConfigSchema.optional(),

    // Opt-in read-only Claude-Mem (:37777) cross-session recall
    claudeMem: ClaudeMemConfigSchema.optional(),
  })
  .strict();

/**
 * Type inferred from StoredConfigSchema
 */
export type StoredConfigValidated = z.infer<typeof StoredConfigSchema>;

/**
 * Validation result with formatted error messages
 */
export interface ConfigValidationError {
  /** The path to the invalid field (e.g., "agents.0.name") */
  path: string;
  /** Human-readable error message */
  message: string;
}

/**
 * Result of validating a configuration
 */
export interface ConfigParseResult {
  /** Whether validation succeeded */
  success: boolean;
  /** The validated data (if success is true) */
  data?: StoredConfigValidated;
  /** Array of validation errors (if success is false) */
  errors?: ConfigValidationError[];
}

/**
 * Validate a configuration object against the schema.
 * @param config The raw configuration object to validate
 * @returns Parse result with validated data or error messages
 */
export function validateStoredConfig(config: unknown): ConfigParseResult {
  const result = StoredConfigSchema.safeParse(config);

  if (result.success) {
    return {
      success: true,
      data: result.data,
    };
  }

  // Format Zod errors into friendly messages
  const errors: ConfigValidationError[] = result.error.issues.map((issue) => ({
    path: issue.path.join('.') || '(root)',
    message: issue.message,
  }));

  return {
    success: false,
    errors,
  };
}

/**
 * Format validation errors into a user-friendly string.
 * @param errors Array of validation errors
 * @param configPath Path to the config file for context
 * @returns Formatted error message
 */
export function formatConfigErrors(
  errors: ConfigValidationError[],
  configPath: string
): string {
  const lines = [`Configuration error in ${configPath}:`];

  for (const error of errors) {
    lines.push(`  • ${error.path}: ${error.message}`);
  }

  return lines.join('\n');
}
