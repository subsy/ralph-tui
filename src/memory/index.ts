/**
 * ABOUTME: Memory module exports for opt-in cross-session recall.
 * Exposes the strictly read-only Claude-Mem (:37777) client and prompt recall helper.
 */

export {
  DEFAULT_CLAUDE_MEM_BASE_URL,
  DEFAULT_CLAUDE_MEM_TIMEOUT_MS,
  DEFAULT_CLAUDE_MEM_MAX_OBSERVATIONS,
  DEFAULT_CLAUDE_MEM_MAX_SNIPPET_CHARS,
  DEFAULT_CLAUDE_MEM_MAX_CONTEXT_CHARS,
  CLAUDE_MEM_MAX_PAYLOAD_BYTES,
  CLAUDE_MEM_MAX_JSON_DEPTH,
  CLAUDE_MEM_MAX_JSON_NUMBER_DIGITS,
  CLAUDE_MEM_USER_AGENT,
  ClaudeMemClient,
  maskSecret,
  hasControlCharacters,
  validateProjectName,
  validateAuthToken,
  isLoopbackHostname,
  validateClaudeMemUrl,
  resolveClaudeMemConfig,
  normalizePositiveObservationId,
  validateJsonBounds,
  parseStrictJson,
  decodeBoundedPayload,
  isPositiveHealthPayload,
  extractTimelineStructuralIds,
  stripPrivateTags,
  redactSecrets,
  sanitizeAndCapSnippet,
  formatMemoryContext,
  buildMemorySearchQuery,
  resolveMemoryContextForTask,
} from './claude-mem.js';

export type {
  ClaudeMemObservation,
  ClaudeMemRecallResult,
  ResolvedClaudeMemConfig,
} from './claude-mem.js';
