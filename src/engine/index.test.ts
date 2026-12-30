/**
 * ABOUTME: Tests for the ExecutionEngine, focusing on prompt preview generation.
 * Verifies that prompt preview works for tasks in all statuses including completed.
 *
 * These tests avoid mock.module() to prevent interfering with other test files.
 * The tracker is injected directly, and filesystem functions gracefully handle
 * non-existent paths by returning empty strings.
 */

import { describe, test, expect } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry } from '../plugins/agents/registry.js';
import { ClaudeAgentPlugin } from '../plugins/agents/builtin/claude.js';
import { AntigravityAgentPlugin } from '../plugins/agents/builtin/antigravity.js';
import { DroidAgentPlugin } from '../plugins/agents/droid/index.js';
import type { AgentPlugin } from '../plugins/agents/types.js';
import type { TrackerPlugin, TrackerTask, TaskFilter } from '../plugins/trackers/types.js';
import type { RalphConfig } from '../config/types.js';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExecutionEngine, buildPrompt } from './index.js';
import { Worker } from '../parallel/worker.js';
import { resolveWorkerProgressFile } from '../logs/progress.js';
import { resolve } from 'node:path';

/**
 * Creates a minimal mock tracker for testing.
 * Uses Partial<TrackerPlugin> with type assertion since we only need
 * the methods that generatePromptPreview actually uses.
 */
function createMockTracker(tasks: TrackerTask[]): TrackerPlugin {
  const mockTracker: Partial<TrackerPlugin> = {
    meta: {
      id: 'mock',
      name: 'Mock Tracker',
      description: 'Mock tracker for testing',
      version: '1.0.0',
      supportsBidirectionalSync: false,
      supportsHierarchy: false,
      supportsDependencies: false,
    },
    getTasks: async (options?: TaskFilter) => {
      if (!options?.status) return tasks;
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      return tasks.filter((t) => statuses.includes(t.status));
    },
    // Provide a simple Handlebars template that includes task ID and title
    getTemplate: () => `Task: {{taskId}} - {{taskTitle}}`,
    getPrdContext: async () => null,
  };
  return mockTracker as TrackerPlugin;
}

/**
 * Creates a mock task with specified properties
 */
function createMockTask(overrides: Partial<TrackerTask> = {}): TrackerTask {
  return {
    id: 'test-001',
    title: 'Test Task',
    status: 'open',
    priority: 2,
    ...overrides,
  };
}

/**
 * Creates a minimal RalphConfig for testing.
 * Uses /tmp paths that don't exist to ensure filesystem functions
 * gracefully return empty strings.
 */
function createMockConfig(overrides: Partial<RalphConfig> = {}): RalphConfig {
  return {
    cwd: '/tmp/ralph-test-nonexistent',
    model: 'test-model',
    agent: { name: 'test', plugin: 'claude', options: {} },
    tracker: { name: 'test', plugin: 'json', options: {} },
    maxIterations: 10,
    iterationDelay: 1000,
    watch: false,
    pollIntervalMs: 30000,
    outputDir: '/tmp/ralph-test-nonexistent/output',
    progressFile: '/tmp/ralph-test-nonexistent/progress.md',
    showTui: false,
    errorHandling: {
      strategy: 'skip',
      maxRetries: 3,
      retryDelayMs: 5000,
      continueOnNonZeroExit: false,
    },
    ...overrides,
  };
}

function createMockAgent(
  stdout = '',
  extractAgentText?: AgentPlugin['extractAgentText']
): AgentPlugin {
  return {
    meta: {
      id: 'engine-test-agent',
      name: 'Engine Test Agent',
      description: 'Agent used by ExecutionEngine tests',
      version: '1.0.0',
      defaultCommand: 'engine-test-agent',
      supportsStreaming: false,
      supportsInterrupt: false,
      supportsFileContext: false,
      supportsSubagentTracing: false,
    },
    initialize: async () => undefined,
    isReady: async () => true,
    detect: async () => ({ available: true, version: '1.0.0' }),
    getSandboxRequirements: () => ({
      authPaths: [],
      binaryPaths: [],
      runtimePaths: [],
      requiresNetwork: false,
    }),
    execute: () => ({
      executionId: 'engine-test-execution',
      promise: Promise.resolve({
        executionId: 'engine-test-execution',
        status: 'completed',
        stdout,
        stderr: '',
        durationMs: 0,
        interrupted: false,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
      }),
      interrupt: () => undefined,
      isRunning: () => false,
    }),
    extractAgentText,
    interrupt: () => false,
    interruptAll: () => undefined,
    getCurrentExecution: () => undefined,
    getSetupQuestions: () => [],
    validateSetup: async () => null,
    validateModel: () => null,
    listModels: () => [],
    preflight: async () => ({ success: true }),
    dispose: async () => undefined,
  };
}

function createExecutionTracker(completeCalls: string[]): TrackerPlugin {
  const task = createMockTask();
  return {
    ...createMockTracker([task]),
    updateTaskStatus: async () => task,
    completeTask: async (id: string) => {
      completeCalls.push(id);
      return {
        success: true,
        message: 'Completed',
        task,
      };
    },
  } as TrackerPlugin;
}

describe('ExecutionEngine', () => {
  describe('completion detection', () => {
    test.each([
      { kind: 'empty', options: {}, completed: false },
      { kind: 'malformed', options: {}, completed: false },
      { kind: 'unknown', options: {}, completed: false },
      { kind: 'narrative', options: {}, completed: true },
      { kind: 'example', options: {}, completed: false },
      { kind: 'example', options: { outputFormat: 'text' }, completed: true },
      { kind: 'example', options: { defaultFlags: ['-o=text'] }, completed: true },
      { kind: 'example', options: { outputFormat: 'text', defaultFlags: ['--output-format', 'stream-json'] }, completed: false },
      { kind: 'example', options: { defaultFlags: ['-o', 'stream-json', '--output-format=text'] }, completed: true },
      { kind: 'narrative', options: { defaultFlags: ['-o', 'text', '--output-format=stream-json'] }, completed: true },
    ])(
      'honors the effective Droid format in the engine: %j', async ({ kind, options, completed }) => {
        const marker = '<promise>COMPLETE</promise>';
        const stdout = kind === 'empty' ? '' : kind === 'malformed' ? `not-json ${marker}`
          : kind === 'example' ? `{"type":"example"}\n${marker}` : JSON.stringify(kind === 'narrative'
            ? { type: 'message', role: 'assistant', text: marker }
            : { futureAgentField: marker });
        const plugin = new DroidAgentPlugin();
        await plugin.initialize({ ...options, enableTracing: false });
        expect(plugin.meta.supportsSubagentTracing).toBe(false);
        const completeCalls: string[] = [];
        const task = createMockTask();
        const engine = new ExecutionEngine(createMockConfig());
        const internals = engine as unknown as {
          agent: AgentPlugin;
          tracker: TrackerPlugin;
          runIteration: (task: TrackerTask) => Promise<{ taskCompleted: boolean }>;
        };
        let executedFlags: string[] | undefined;
        let extractedFlags: string[] | undefined;
        const agent = createMockAgent(stdout, (output, options) => {
          extractedFlags = options?.flags;
          return plugin.extractAgentText(output, options);
        });
        const execute = agent.execute;
        agent.execute = (prompt, files, options) => {
          executedFlags = options?.flags;
          return execute(prompt, files, options);
        };
        internals.agent = agent;
        internals.tracker = createExecutionTracker(completeCalls);
        const result = await internals.runIteration(task);
        expect(extractedFlags).toEqual(executedFlags);
        expect(result.taskCompleted).toBe(completed);
        expect(completeCalls).toEqual(completed ? [task.id] : []);
      }
    );

    test.each([
      { kind: 'tool_use', printMode: 'stream', tracing: false, completed: false },
      { kind: 'thinking', printMode: 'stream', tracing: false, completed: false },
      { kind: 'tool_result', printMode: 'json', tracing: false, completed: false },
      { kind: 'thinking', printMode: 'text', tracing: true, completed: false },
      { kind: 'plain', printMode: 'text', tracing: false, completed: true },
      { kind: 'adjacent', printMode: 'stream', tracing: false, completed: true },
      { kind: 'result-error', printMode: 'stream', tracing: true, completed: false },
      { kind: 'result-error-subtype', printMode: 'stream', tracing: true, completed: false },
      { kind: 'result-error-metadata', printMode: 'stream', tracing: true, completed: false },
      { kind: 'result-success', printMode: 'stream', tracing: true, completed: true },
    ])('handles actual Claude capture: $kind/$printMode/tracing=$tracing', async ({ kind, printMode, tracing, completed }) => {
      const directory = await mkdtemp(join(tmpdir(), 'ralph-completion-capture-'));
      try {
        const marker = '<promise>COMPLETE</promise>';
        const payload = 'x'.repeat(2_100_000) + marker;
        const block = kind === 'tool_use'
          ? { type: kind, id: 'tool-1', name: 'Read', input: { data: payload } }
          : kind === 'tool_result'
            ? { type: kind, tool_use_id: 'tool-1', content: payload }
            : { type: 'thinking', thinking: payload };
        const record = JSON.stringify({
          type: kind === 'tool_result' ? 'user' : 'assistant',
          message: { content: [block] },
        });
        const resultRecord = kind.startsWith('result-') ? JSON.stringify({
          type: 'result', result: marker,
          ...(kind === 'result-error' ? { is_error: true, subtype: 'error_during_execution' } : {}),
          ...(kind === 'result-error-subtype' ? { subtype: 'error_max_turns' } : {}),
          ...(kind === 'result-error-metadata' ? { error: { message: marker } } : {}),
          ...(kind === 'result-success' ? { is_error: false, subtype: 'success' } : {}),
        }) : undefined;
        const stdout = resultRecord ?? (kind === 'plain' ? payload : kind === 'adjacent'
          ? [record, ...['<promise>COM', 'PLETE</promise>'].map((text) => JSON.stringify({
            type: 'assistant', message: { content: [{ type: 'text', text }] },
          }))].join('\n') : record);
        const fixture = join(directory, 'stdout.jsonl');
        await writeFile(fixture, stdout + '\n');
        const plugin = new class extends ClaudeAgentPlugin {
          override readonly meta = { ...new ClaudeAgentPlugin().meta, supportsSubagentTracing: tracing };
          protected override buildArgs(): string[] {
            return ['-e', `await Bun.stdin.text(); process.stdout.write(await Bun.file(${JSON.stringify(fixture)}).text())`];
          }
        }();
        await plugin.initialize({ command: process.execPath, printMode, skipPermissions: false });
        let captured = '';
        let exitCode: number | undefined;
        let status: string | undefined;
        const execute = plugin.execute.bind(plugin);
        plugin.execute = (...args) => {
          const handle = execute(...args);
          return { ...handle, promise: handle.promise.then((result) => {
            captured = result.stdout;
            exitCode = result.exitCode;
            status = result.status;
            return result;
          }) };
        };
        const completeCalls: string[] = [];
        const task = createMockTask();
        const engine = new ExecutionEngine({ ...createMockConfig(), model: undefined, cwd: directory });
        const internals = engine as unknown as {
          agent: AgentPlugin;
          tracker: TrackerPlugin;
          runIteration: (task: TrackerTask) => Promise<{ taskCompleted: boolean }>;
        };
        internals.agent = plugin;
        internals.tracker = createExecutionTracker(completeCalls);

        const result = await internals.runIteration(task);

        expect(exitCode).toBe(0);
        expect(status).toBe('completed');
        expect(captured.length).toBe(Math.min(2_000_000, stdout.length + 1));
        expect(captured.startsWith('[...agent output truncated in memory...]\n')).toBe(stdout.length + 1 > 2_000_000);
        expect(captured).toContain(marker);
        expect(result.taskCompleted).toBe(completed);
        expect(completeCalls).toEqual(completed ? [task.id] : []);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    test.each([
      {
        name: 'thinking-only Claude output does not fall back to raw JSON',
        plugin: new ClaudeAgentPlugin(),
        stdout: JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'thinking', thinking: '<promise>COMPLETE</promise>' }] },
        }),
        completed: false,
      },
      {
        name: 'plain text retains completion detection',
        plugin: new ClaudeAgentPlugin(),
        stdout: '<promise>COMPLETE</promise>',
        completed: true,
      },
      {
        name: 'adjacent Antigravity deltas complete the task',
        plugin: new AntigravityAgentPlugin(),
        stdout: ['<promise>COM', 'PLETE</promise>'].map((text_delta) => JSON.stringify({
          event: 'step_update', step_update: { step_type: 'agent_response', text_delta },
        })).join('\n'),
        completed: true,
      },
      {
        name: 'Antigravity tool boundaries cannot form a completion marker',
        plugin: new AntigravityAgentPlugin(),
        stdout: [
          { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '<promise>' } },
          { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE' } },
          { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'COMPLETE</promise>' } },
        ].map((record) => JSON.stringify(record)).join('\n'),
        completed: false,
      },
    ])('$name', async ({ plugin, stdout, completed }) => {
      const completeCalls: string[] = [];
      const task = createMockTask();
      const engine = new ExecutionEngine(createMockConfig());
      const internals = engine as unknown as {
        agent: AgentPlugin;
        tracker: TrackerPlugin;
        runIteration: (task: TrackerTask) => Promise<{ taskCompleted: boolean }>;
      };
      internals.agent = createMockAgent(stdout, plugin.extractAgentText.bind(plugin));
      internals.tracker = createExecutionTracker(completeCalls);

      const result = await internals.runIteration(task);

      expect(result.taskCompleted).toBe(completed);
      expect(completeCalls).toEqual(completed ? [task.id] : []);
    });

    test('ignores completion markers in structured tool results', async () => {
      const stdout = [
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: 'Which database should I use?' }],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                content: '<promise>COMPLETE</promise>',
              },
            ],
          },
        }),
      ].join('\n');
      const claude = new ClaudeAgentPlugin();
      const completeCalls: string[] = [];
      const task = createMockTask();
      const engine = new ExecutionEngine(createMockConfig());
      const internals = engine as unknown as {
        agent: AgentPlugin;
        tracker: TrackerPlugin;
        runIteration: (task: TrackerTask) => Promise<{ taskCompleted: boolean }>;
      };
      internals.agent = createMockAgent(stdout, claude.extractAgentText.bind(claude));
      internals.tracker = createExecutionTracker(completeCalls);

      const result = await internals.runIteration(task);

      expect(result.taskCompleted).toBe(false);
      expect(completeCalls).toHaveLength(0);
    });

    test('completes when the marker is in assistant narrative text', async () => {
      const stdout = JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: '<promise>COMPLETE</promise>' }],
        },
      });
      const claude = new ClaudeAgentPlugin();
      const completeCalls: string[] = [];
      const task = createMockTask();
      const engine = new ExecutionEngine(createMockConfig());
      const internals = engine as unknown as {
        agent: AgentPlugin;
        tracker: TrackerPlugin;
        runIteration: (task: TrackerTask) => Promise<{ taskCompleted: boolean }>;
      };
      internals.agent = createMockAgent(stdout, claude.extractAgentText.bind(claude));
      internals.tracker = createExecutionTracker(completeCalls);

      const result = await internals.runIteration(task);

      expect(result.taskCompleted).toBe(true);
      expect(completeCalls).toEqual([task.id]);
    });
  });

  test.each(['notes/progress.md', '/tmp/shared-progress.md', '../progress.md', '.ralph-tui/progress.md', '', '   '])
    ('isolates worker config and prompt instructions from main path %j', async (progressFile) => {
      const registry = AgentRegistry.getInstance();
      if (!registry.hasPlugin('engine-test-agent')) registry.registerBuiltin(createMockAgent);
      const config = createMockConfig();
      config.progressFile = progressFile;
      config.promptTemplate = resolve(import.meta.dir, '../plugins/trackers/builtin/json/template.hbs');
      config.agent = {
        name: 'engine-test-agent', plugin: 'engine-test-agent', options: { customOption: 'preserved' },
      };
      const task = createMockTask();
      const tracker = createMockTracker([task]);
      const worktreePath = '/tmp/ralph-isolated-worker-nonexistent';
      const worker = new Worker({
        id: 'path-worker', task, cwd: config.cwd, worktreePath, branchName: 'worker-branch',
      }, 2);
      await worker.initialize(config, tracker);
      const engine = (worker as unknown as { engine: ExecutionEngine }).engine;
      const workerConfig = (engine as unknown as { config: RalphConfig }).config;
      expect(workerConfig.cwd).toBe(worktreePath);
      expect(workerConfig.progressFile).toBe(resolveWorkerProgressFile(worktreePath));
      expect(workerConfig.autoCommit).toBe(true);
      expect(workerConfig.agent.options).toEqual({ customOption: 'preserved' });
      const preview = await engine.generatePromptPreview(task.id);
      expect(preview.success).toBe(true);
      if (preview.success) {
        expect(preview.source).toBe(config.promptTemplate);
        expect(preview.prompt).toContain('APPEND to `.ralph-tui/progress.md`');
        expect(preview.prompt).toContain('Study `.ralph-tui/progress.md`');
      }
      expect(config.progressFile).toBe(progressFile);
    });

  describe('initialize', () => {
    test('uses an injected tracker in normal mode', async () => {
      const registry = AgentRegistry.getInstance();
      if (!registry.hasPlugin('engine-test-agent')) {
        registry.registerBuiltin(createMockAgent);
      }

      const config = createMockConfig();
      config.agent = { name: 'engine-test-agent', plugin: 'engine-test-agent', options: {} };
      config.tracker = { name: 'unused', plugin: 'missing-tracker', options: {} };

      let syncCalls = 0;
      const getTasksFilters: TaskFilter[] = [];
      const injectedTracker = {
        ...createMockTracker([createMockTask({ id: 'task-1' })]),
        sync: async () => {
          syncCalls++;
          return {
            success: true,
            message: 'Synced',
            syncedAt: new Date().toISOString(),
          };
        },
        getTasks: async (filter?: TaskFilter) => {
          if (filter) {
            getTasksFilters.push(filter);
          }
          return [createMockTask({ id: 'task-1' })];
        },
      } as TrackerPlugin;

      const engine = new ExecutionEngine(config);

      await engine.initialize(undefined, { tracker: injectedTracker });

      expect(syncCalls).toBe(1);
      expect(getTasksFilters).toEqual([{ status: ['open', 'in_progress'] }]);
      expect(engine.getState().totalTasks).toBe(1);
    });
  });

  describe('generatePromptPreview', () => {
    test('returns prompt for open tasks', async () => {
      const openTask = createMockTask({ id: 'task-open', status: 'open', title: 'Open Task' });
      const mockTracker = createMockTracker([openTask]);

      const engine = new ExecutionEngine(createMockConfig());

      // Inject mock tracker directly
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;

      const result = await engine.generatePromptPreview('task-open');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.prompt).toContain('task-open');
        expect(result.prompt).toContain('Open Task');
      }
    });

    test('returns prompt for in_progress tasks', async () => {
      const inProgressTask = createMockTask({
        id: 'task-progress',
        status: 'in_progress',
        title: 'In Progress Task',
      });
      const mockTracker = createMockTracker([inProgressTask]);

      const engine = new ExecutionEngine(createMockConfig());

      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;

      const result = await engine.generatePromptPreview('task-progress');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.prompt).toContain('task-progress');
        expect(result.prompt).toContain('In Progress Task');
      }
    });

    test('returns prompt for completed tasks', async () => {
      // This is the key test case - completed tasks should work
      const completedTask = createMockTask({
        id: 'task-done',
        status: 'completed',
        title: 'Completed Task',
      });
      const mockTracker = createMockTracker([completedTask]);

      const engine = new ExecutionEngine(createMockConfig());

      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;

      const result = await engine.generatePromptPreview('task-done');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.prompt).toContain('task-done');
        expect(result.prompt).toContain('Completed Task');
      }
    });

    test('returns error for non-existent task', async () => {
      const mockTracker = createMockTracker([]);

      const engine = new ExecutionEngine(createMockConfig());

      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;

      const result = await engine.generatePromptPreview('nonexistent');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('Task not found');
        expect(result.error).toContain('nonexistent');
      }
    });

    test('returns error when no tracker configured', async () => {
      const engine = new ExecutionEngine(createMockConfig());

      // Don't set a tracker - it should be null/undefined

      const result = await engine.generatePromptPreview('any-task');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('No tracker configured');
      }
    });

    test('can generate preview for mixed status tasks', async () => {
      // Verify that the filter includes all three statuses
      const tasks = [
        createMockTask({ id: 'task-1', status: 'open', title: 'Open' }),
        createMockTask({ id: 'task-2', status: 'in_progress', title: 'In Progress' }),
        createMockTask({ id: 'task-3', status: 'completed', title: 'Completed' }),
      ];
      const mockTracker = createMockTracker(tasks);

      const engine = new ExecutionEngine(createMockConfig());

      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;

      // All three should work
      const result1 = await engine.generatePromptPreview('task-1');
      const result2 = await engine.generatePromptPreview('task-2');
      const result3 = await engine.generatePromptPreview('task-3');

      expect(result1.success).toBe(true);
      expect(result2.success).toBe(true);
      expect(result3.success).toBe(true);
    });
  });

  describe('getSubagentDetails', () => {
    test('returns undefined for non-existent subagent', () => {
      const engine = new ExecutionEngine(createMockConfig());
      const result = engine.getSubagentDetails('non-existent-id');
      expect(result).toBeUndefined();
    });

    test('returns undefined when no subagents have been tracked', () => {
      const engine = new ExecutionEngine(createMockConfig());
      // No subagents tracked yet
      const result = engine.getSubagentDetails('any-id');
      expect(result).toBeUndefined();
    });
  });

  describe('getSubagentOutput', () => {
    test('returns undefined for non-existent subagent', () => {
      const engine = new ExecutionEngine(createMockConfig());
      const result = engine.getSubagentOutput('non-existent-id');
      expect(result).toBeUndefined();
    });
  });

  describe('getActiveSubagentId', () => {
    test('returns undefined when no subagents are active', () => {
      const engine = new ExecutionEngine(createMockConfig());
      const result = engine.getActiveSubagentId();
      expect(result).toBeUndefined();
    });
  });

  describe('getSubagentTree', () => {
    test('returns empty array when no subagents', () => {
      const engine = new ExecutionEngine(createMockConfig());
      const result = engine.getSubagentTree();
      expect(result).toEqual([]);
    });
  });

  describe('filteredTaskIds config', () => {
    test('accepts filteredTaskIds in config', () => {
      const config = createMockConfig();
      config.filteredTaskIds = ['task-1', 'task-2'];

      const engine = new ExecutionEngine(config);

      // Engine should be created successfully with filteredTaskIds
      expect(engine).toBeInstanceOf(ExecutionEngine);
    });

    test('accepts empty filteredTaskIds array', () => {
      const config = createMockConfig();
      config.filteredTaskIds = [];

      const engine = new ExecutionEngine(config);

      expect(engine).toBeInstanceOf(ExecutionEngine);
    });

    test('accepts undefined filteredTaskIds', () => {
      const config = createMockConfig();
      config.filteredTaskIds = undefined;

      const engine = new ExecutionEngine(config);

      expect(engine).toBeInstanceOf(ExecutionEngine);
    });

    test('getNextAvailableTask skips disallowed tasks and finds allowed one', async () => {
      // Create tasks where the first one is NOT in the allowed list
      const tasks = [
        createMockTask({ id: 'task-1', status: 'open', title: 'Task 1' }),
        createMockTask({ id: 'task-2', status: 'open', title: 'Task 2' }),
        createMockTask({ id: 'task-3', status: 'open', title: 'Task 3' }),
      ];

      // Mock tracker that returns tasks in order, respecting excludeIds
      const mockTracker: Partial<TrackerPlugin> = {
        meta: {
          id: 'mock',
          name: 'Mock Tracker',
          description: 'Mock tracker for testing',
          version: '1.0.0',
          supportsBidirectionalSync: false,
          supportsHierarchy: false,
          supportsDependencies: false,
        },
        getTasks: async () => tasks,
        // Simulate getNextTask that respects excludeIds - returns first non-excluded task
        getNextTask: async (options?: { excludeIds?: string[] }) => {
          const excluded = new Set(options?.excludeIds ?? []);
          return tasks.find((t) => !excluded.has(t.id)) ?? undefined;
        },
        getTemplate: () => `Task: {{taskId}}`,
        getPrdContext: async () => null,
      };

      // Only allow task-2 and task-3 (NOT task-1)
      // So task-1 should be skipped and task-2 should be returned
      const config = createMockConfig();
      config.filteredTaskIds = ['task-2', 'task-3'];

      const engine = new ExecutionEngine(config);
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker as TrackerPlugin;

      // Access private method via type casting
      const getNextTask = (engine as unknown as { getNextAvailableTask: () => Promise<TrackerTask | null> })
        .getNextAvailableTask.bind(engine);

      const result = await getNextTask();

      // task-1 should be skipped (not in filteredTaskIds), task-2 should be returned
      expect(result).not.toBeNull();
      expect(result?.id).toBe('task-2');
    });

    test('getNextAvailableTask returns null when no allowed tasks exist', async () => {
      // Create tasks where NONE are in the allowed list
      const tasks = [
        createMockTask({ id: 'task-1', status: 'open', title: 'Task 1' }),
        createMockTask({ id: 'task-2', status: 'open', title: 'Task 2' }),
      ];

      // Mock tracker that returns tasks in order, respecting excludeIds
      const mockTracker: Partial<TrackerPlugin> = {
        meta: {
          id: 'mock',
          name: 'Mock Tracker',
          description: 'Mock tracker for testing',
          version: '1.0.0',
          supportsBidirectionalSync: false,
          supportsHierarchy: false,
          supportsDependencies: false,
        },
        getTasks: async () => tasks,
        getNextTask: async (options?: { excludeIds?: string[] }) => {
          const excluded = new Set(options?.excludeIds ?? []);
          return tasks.find((t) => !excluded.has(t.id)) ?? undefined;
        },
        getTemplate: () => `Task: {{taskId}}`,
        getPrdContext: async () => null,
      };

      // Only allow task-99 (which doesn't exist)
      const config = createMockConfig();
      config.filteredTaskIds = ['task-99'];

      const engine = new ExecutionEngine(config);
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker as TrackerPlugin;

      const getNextTask = (engine as unknown as { getNextAvailableTask: () => Promise<TrackerTask | null> })
        .getNextAvailableTask.bind(engine);

      const result = await getNextTask();

      // No tasks match filteredTaskIds, so null should be returned
      expect(result).toBeNull();
    });

    test('getNextAvailableTask returns task when in filteredTaskIds', async () => {
      const tasks = [
        createMockTask({ id: 'task-1', status: 'open', title: 'Task 1' }),
        createMockTask({ id: 'task-2', status: 'open', title: 'Task 2' }),
      ];

      const mockTracker: Partial<TrackerPlugin> = {
        meta: {
          id: 'mock',
          name: 'Mock Tracker',
          description: 'Mock tracker for testing',
          version: '1.0.0',
          supportsBidirectionalSync: false,
          supportsHierarchy: false,
          supportsDependencies: false,
        },
        getTasks: async () => tasks,
        getNextTask: async () => tasks[0], // Returns task-1
        getTemplate: () => `Task: {{taskId}}`,
        getPrdContext: async () => null,
      };

      // Allow task-1 (which is the one returned by getNextTask)
      const config = createMockConfig();
      config.filteredTaskIds = ['task-1', 'task-2'];

      const engine = new ExecutionEngine(config);
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker as TrackerPlugin;

      const getNextTask = (engine as unknown as { getNextAvailableTask: () => Promise<TrackerTask | null> })
        .getNextAvailableTask.bind(engine);

      const result = await getNextTask();

      // task-1 should be returned since it's in filteredTaskIds
      expect(result).not.toBeNull();
      expect(result?.id).toBe('task-1');
    });

    test('getNextAvailableTask returns null when filteredTaskIds is empty array', async () => {
      const tasks = [createMockTask({ id: 'task-1', status: 'open', title: 'Task 1' })];

      const mockTracker: Partial<TrackerPlugin> = {
        meta: {
          id: 'mock',
          name: 'Mock Tracker',
          description: 'Mock tracker for testing',
          version: '1.0.0',
          supportsBidirectionalSync: false,
          supportsHierarchy: false,
          supportsDependencies: false,
        },
        getTasks: async () => tasks,
        getNextTask: async () => tasks[0],
        getTemplate: () => `Task: {{taskId}}`,
        getPrdContext: async () => null,
      };

      // Empty filteredTaskIds means no tasks are allowed (explicit empty list)
      const config = createMockConfig();
      config.filteredTaskIds = [];

      const engine = new ExecutionEngine(config);
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker as TrackerPlugin;

      const getNextTask = (engine as unknown as { getNextAvailableTask: () => Promise<TrackerTask | null> })
        .getNextAvailableTask.bind(engine);

      const result = await getNextTask();

      // Empty filteredTaskIds should return null (no tasks allowed)
      expect(result).toBeNull();
    });

    test('getNextAvailableTask returns task when filteredTaskIds is undefined', async () => {
      const tasks = [createMockTask({ id: 'task-1', status: 'open', title: 'Task 1' })];

      const mockTracker: Partial<TrackerPlugin> = {
        meta: {
          id: 'mock',
          name: 'Mock Tracker',
          description: 'Mock tracker for testing',
          version: '1.0.0',
          supportsBidirectionalSync: false,
          supportsHierarchy: false,
          supportsDependencies: false,
        },
        getTasks: async () => tasks,
        getNextTask: async () => tasks[0],
        getTemplate: () => `Task: {{taskId}}`,
        getPrdContext: async () => null,
      };

      // No filteredTaskIds set
      const config = createMockConfig();

      const engine = new ExecutionEngine(config);
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker as TrackerPlugin;

      const getNextTask = (engine as unknown as { getNextAvailableTask: () => Promise<TrackerTask | null> })
        .getNextAvailableTask.bind(engine);

      const result = await getNextTask();

      expect(result).not.toBeNull();
      expect(result?.id).toBe('task-1');
    });
  });

  describe('refreshTasks', () => {
    test('emits tasks:refreshed event with fresh tasks', async () => {
      const tasks = [
        createMockTask({ id: 'task-1', status: 'open', title: 'Task 1' }),
        createMockTask({ id: 'task-2', status: 'in_progress', title: 'Task 2' }),
      ];
      const mockTracker = createMockTracker(tasks);
      const engine = new ExecutionEngine(createMockConfig());
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;

      const events: Array<{ type: string; tasks?: TrackerTask[] }> = [];
      engine.on((event) => {
        if (event.type === 'tasks:refreshed') {
          events.push({ type: event.type, tasks: event.tasks });
        }
      });

      await engine.refreshTasks();

      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe('tasks:refreshed');
      expect(events[0]!.tasks).toHaveLength(2);
      expect(events[0]!.tasks![0]!.id).toBe('task-1');
    });

    test('updates totalTasks count with open/in_progress only', async () => {
      const tasks = [
        createMockTask({ id: 'task-1', status: 'open' }),
        createMockTask({ id: 'task-2', status: 'in_progress' }),
        createMockTask({ id: 'task-3', status: 'completed' }),
      ];
      const mockTracker = createMockTracker(tasks);
      const engine = new ExecutionEngine(createMockConfig());
      (engine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;

      await engine.refreshTasks();

      const state = engine.getState();
      expect(state.totalTasks).toBe(2);
    });

    test('is a no-op when no tracker', async () => {
      const engine = new ExecutionEngine(createMockConfig());
      // Ensure tracker is null (default state before initialize)

      const events: Array<{ type: string }> = [];
      engine.on((event) => events.push({ type: event.type }));

      // Should not throw
      await engine.refreshTasks();

      // Should not emit any events
      const refreshEvents = events.filter((e) => e.type === 'tasks:refreshed');
      expect(refreshEvents).toHaveLength(0);
    });
  });

  describe('claudeMem prompt path parity', () => {
    test('routes buildPrompt and generatePromptPreview through the same fail-closed path and leaves custom templates untouched when disabled', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'ralph-claude-mem-preview-'));
      const customTemplatePath = join(tempDir, 'custom.hbs');
      const customTemplateContent = 'Custom Task {{taskId}}: {{taskTitle}}\n';
      await writeFile(customTemplatePath, customTemplateContent, 'utf-8');

      let serverCalls = 0;
      const server = http.createServer((req, res) => {
        serverCalls += 1;
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname === '/api/health') {
          res.writeHead(200);
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        if (reqUrl.pathname === '/api/search') {
          res.writeHead(200);
          res.end(JSON.stringify({ observations: [{ id: 5, project: 'ralph-tui' }] }));
          return;
        }
        if (reqUrl.pathname === '/api/observations/batch') {
          res.writeHead(200);
          res.end(
            JSON.stringify({
              observations: [
                { id: 5, project: 'ralph-tui', title: 'Decision', text: 'Keep preview and live path identical.' },
              ],
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      let serverClosed = false;
      const closeServer = async (): Promise<void> => {
        if (serverClosed) return;
        serverClosed = true;
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      };

      try {
        const task = createMockTask({ id: 'task-mem-1', title: 'Verify shared prompt path' });
        const mockTracker = createMockTracker([task]);
        mockTracker.getTemplate = () =>
          'Task: {{taskId}} - {{taskTitle}}{{#if memoryContext}}\n\n{{memoryContext}}{{/if}}';

        // 1. Disabled by default: custom .hbs untouched and 0 HTTP calls
        const disabledConfig = createMockConfig({
          cwd: tempDir,
          promptTemplate: customTemplatePath,
        });
        const disabledEngine = new ExecutionEngine(disabledConfig);
        (disabledEngine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;
        const disabledPreview = await disabledEngine.generatePromptPreview('task-mem-1');
        const disabledBuilt = await buildPrompt(task, disabledConfig, mockTracker);

        expect(disabledPreview.success).toBe(true);
        if (disabledPreview.success) {
          expect(disabledPreview.prompt).toBe(disabledBuilt);
          expect(disabledPreview.prompt).toBe('Custom Task task-mem-1: Verify shared prompt path');
        }
        expect(serverCalls).toBe(0);

        // 2. Enabled with live loopback server: both buildPrompt and generatePromptPreview render memoryContext
        const enabledConfig = createMockConfig({
          cwd: tempDir,
          claudeMem: {
            enabled: true,
            baseUrl,
            project: 'ralph-tui',
            allowSave: false,
            allowRemote: false,
          },
        });
        const enabledEngine = new ExecutionEngine(enabledConfig);
        (enabledEngine as unknown as { tracker: TrackerPlugin }).tracker = mockTracker;
        const enabledPreview = await enabledEngine.generatePromptPreview('task-mem-1');
        const enabledBuilt = await buildPrompt(task, enabledConfig, mockTracker);

        expect(enabledPreview.success).toBe(true);
        if (enabledPreview.success) {
          expect(enabledPreview.prompt).toBe(enabledBuilt);
          expect(enabledPreview.prompt).toContain('Keep preview and live path identical.');
        }

        // 3. Unavailable server: both paths fail closed cleanly with identical output
        await closeServer();
        const failBuilt = await buildPrompt(task, enabledConfig, mockTracker);
        const failPreview = await enabledEngine.generatePromptPreview('task-mem-1');
        expect(failPreview.success).toBe(true);
        if (failPreview.success) {
          expect(failPreview.prompt).toBe(failBuilt);
          expect(failPreview.prompt).not.toContain('Cross-Session Memory');
          expect(failPreview.prompt).not.toContain('Keep preview and live path identical.');
        }
      } finally {
        await closeServer();
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });
});
