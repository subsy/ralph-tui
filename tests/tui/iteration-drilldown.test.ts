/**
 * ABOUTME: Runtime tests for opening iteration details from the RunApp history view.
 * Drives the real component with OpenTUI's in-memory renderer and mock key input.
 */

import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from '@opentui/react';
import { createTestRenderer } from '@opentui/core/testing';
import { RunApp, type RunAppProps } from '../../src/tui/components/RunApp.js';
import type { EngineEventListener, ExecutionEngine, IterationResult } from '../../src/engine/index.js';
import * as logs from '../../src/logs/index.js';
import type { IterationLog, SubagentTrace } from '../../src/logs/types.js';
import { createTrackerTask } from '../factories/tracker-task.js';
import { createSuccessfulExecution } from '../mocks/agent-responses.js';

const reactGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let previousActEnvironment: boolean | undefined;
const cleanups: Array<() => void> = [];

beforeAll(() => {
  previousActEnvironment = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
  reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  reactGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Build the result the engine reports for a completed iteration. */
function createResult(
  iteration: number,
  startedAt = `2026-01-02T00:0${iteration}:00.000Z`
): IterationResult {
  return {
    iteration,
    status: 'completed',
    task: createTrackerTask(),
    taskCompleted: true,
    promiseComplete: true,
    agentResult: createSuccessfulExecution('completed'),
    durationMs: 1,
    startedAt,
    endedAt: startedAt,
  };
}

/** Build a persisted trace with the given number of subagents. */
function createTrace(totalSubagents: number): SubagentTrace {
  return {
    events: [
      {
        id: 'sub-1',
        type: 'spawn',
        timestamp: '2026-01-02T00:01:00.000Z',
        agentType: 'Explore',
        description: 'Map the parser',
      },
    ],
    hierarchy: [],
    stats: {
      totalSubagents,
      byType: { Explore: totalSubagents },
      totalDurationMs: 0,
      failureCount: 0,
      maxDepth: 1,
    },
  };
}

/** Create a project directory that is removed after the test. */
function createProjectDir(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'ralph-iteration-drilldown-'));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

/** Spy on log reads, calling through unless the test overrides the implementation. */
function spyOnLogReads() {
  const spy = spyOn(logs, 'getIterationLogsByTask');
  cleanups.push(() => spy.mockRestore());
  return spy;
}

/** Render RunApp with a stub engine and switch to the iteration history view. */
async function renderHistory(completedIterations: number, props: Partial<RunAppProps> = {}) {
  let listener: EngineEventListener | undefined;
  const engine = {
    getIterationInfo: () => ({ currentIteration: 0, maxIterations: 10 }),
    getState: () => ({ currentIteration: 0, currentOutput: '', iterations: [] }),
    on: (next: EngineEventListener) => {
      listener = next;
      return () => {};
    },
  } as unknown as ExecutionEngine;
  const terminal = await createTestRenderer({ width: 160, height: 64 });
  const root = createRoot(terminal.renderer);
  cleanups.push(() => {
    act(() => root.unmount());
    terminal.renderer.destroy();
  });
  const drillDown = mock((_iteration: IterationResult) => {});

  await act(async () => {
    root.render(
      createElement(RunApp, {
        engine,
        cwd: '/nonexistent/ralph-iteration-drilldown',
        initialTasks: [createTrackerTask()],
        onIterationDrillDown: drillDown,
        ...props,
      })
    );
  });

  for (let iteration = 1; iteration <= completedIterations; iteration++) {
    await act(async () => {
      listener!({
        type: 'iteration:completed',
        timestamp: new Date().toISOString(),
        result: createResult(iteration),
      });
    });
  }

  const press = async (key: 'v' | 'RETURN' | 'ARROW_DOWN' | 'ESCAPE') => {
    await act(async () => {
      await terminal.mockInput.pressKeys([key], 10);
      // A lone escape byte is only emitted after the input parser's timeout
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await terminal.renderOnce();
  };

  /** Let pending log reads finish and render their result. */
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
    }
    await terminal.renderOnce();
    expect(terminal.captureCharFrame()).not.toContain('Loading subagent trace');
  };

  await press('v');
  expect(terminal.captureCharFrame()).toContain('Iteration 1 of 10');

  return { terminal, press, settle, drillDown };
}

describe('RunApp iteration drilldown', () => {
  test('Enter opens the selected completed iteration', async () => {
    const { terminal, press, drillDown } = await renderHistory(2);

    await press('ARROW_DOWN');
    await press('RETURN');

    expect(drillDown).toHaveBeenCalledTimes(1);
    expect(drillDown.mock.calls[0]![0].iteration).toBe(2);
    expect(terminal.captureCharFrame()).toContain('Iteration Details [Esc to go back]');

    await press('ESCAPE');

    expect(terminal.captureCharFrame()).toContain('Iteration 1 of 10');
    expect(terminal.captureCharFrame()).not.toContain('Iteration Details');
  });

  test('Enter does nothing when a pending iteration is selected', async () => {
    const { terminal, press, drillDown } = await renderHistory(1);

    await press('ARROW_DOWN');
    await press('RETURN');

    expect(drillDown).not.toHaveBeenCalled();
    expect(terminal.captureCharFrame()).toContain('Iteration 2 of 10');
    expect(terminal.captureCharFrame()).not.toContain('Iteration Details [Esc to go back]');
  });

  test('Enter does nothing before any iteration has completed', async () => {
    const { terminal, press, drillDown } = await renderHistory(0);

    await press('RETURN');

    expect(drillDown).not.toHaveBeenCalled();
    expect(terminal.captureCharFrame()).not.toContain('Iteration Details [Esc to go back]');
  });

  test('Enter on a pending iteration still restarts a stopped parallel run', async () => {
    const onParallelStart = mock(() => {});
    const { press } = await renderHistory(0, { isParallelMode: true, onParallelStart });

    await press('RETURN');

    expect(onParallelStart).toHaveBeenCalledTimes(1);
  });

  test('loads a persisted subagent trace once per visit', async () => {
    const cwd = createProjectDir();
    const subagentTrace: SubagentTrace = {
      events: [
        {
          id: 'sub-1',
          type: 'spawn',
          timestamp: '2026-01-02T00:01:00.000Z',
          agentType: 'Explore',
          description: 'Map the parser',
          prompt: 'Map the parser',
        },
      ],
      hierarchy: [
        {
          state: {
            id: 'sub-1',
            agentType: 'Explore',
            description: 'Map the parser',
            status: 'completed',
            spawnedAt: '2026-01-02T00:01:00.000Z',
            childIds: [],
          },
          children: [],
        },
      ],
      stats: {
        totalSubagents: 1,
        byType: { Explore: 1 },
        totalDurationMs: 0,
        failureCount: 0,
        maxDepth: 1,
      },
    };
    await logs.saveIterationLog(cwd, createResult(1), '', '', { subagentTrace });
    const readLogs = spyOnLogReads();
    const { terminal, press, settle } = await renderHistory(1, { cwd });
    await settle();
    readLogs.mockClear();

    await press('RETURN');
    await settle();

    expect(terminal.captureCharFrame()).toContain('Map the parser');
    expect(readLogs).toHaveBeenCalledTimes(1);
  });

  test('ignores logs of the same iteration number from an earlier session', async () => {
    const cwd = createProjectDir();
    const save = (result: IterationResult, model: string) =>
      logs.saveIterationLog(cwd, result, '', '', { config: { model }, sessionId: model });
    await save(createResult(1, '2026-01-01T00:01:00.000Z'), 'earlier-model');
    await save(createResult(2, '2026-01-01T00:02:00.000Z'), 'earlier-model');
    await save(createResult(1), 'current-model');
    const { terminal, press, settle } = await renderHistory(2, { cwd });

    await press('RETURN');
    await settle();

    expect(terminal.captureCharFrame()).toContain('current-model');
    expect(terminal.captureCharFrame()).not.toContain('earlier-model');

    // Iteration 2 has no log of its own
    await press('ESCAPE');
    await press('ARROW_DOWN');
    await press('RETURN');
    await settle();

    expect(terminal.captureCharFrame()).toContain('Iteration Details [Esc to go back]');
    expect(terminal.captureCharFrame()).not.toContain('earlier-model');
  });

  test('shows the path of the saved log, or none when the iteration has no log', async () => {
    const cwd = createProjectDir();
    const logPath = await logs.saveIterationLog(cwd, createResult(1), '', '', {
      sessionId: 'session-1',
    });
    const { terminal, press, settle } = await renderHistory(2, { cwd });

    await press('RETURN');
    await settle();

    expect(terminal.captureCharFrame()).toContain(logPath);

    await press('ESCAPE');
    await press('ARROW_DOWN');
    await press('RETURN');
    await settle();

    expect(terminal.captureCharFrame()).toContain('Iteration Details [Esc to go back]');
    expect(terminal.captureCharFrame()).not.toContain('Persisted Output');
  });

  test('loads details from a custom output directory', async () => {
    const cwd = createProjectDir();
    const outputDir = 'custom-logs';
    const logPath = await logs.saveIterationLog(cwd, createResult(1), '', '', {
      config: { model: 'custom-dir-model', outputDir },
    });
    const { terminal, press, settle } = await renderHistory(1, { cwd, outputDir });

    await press('RETURN');
    await settle();

    expect(terminal.captureCharFrame()).toContain('custom-dir-model');
    expect(terminal.captureCharFrame()).toContain(logPath);
  });

  test('a pending history read does not replace stats loaded by the detail view', async () => {
    const cwd = createProjectDir();
    await logs.saveIterationLog(cwd, createResult(1, '2026-01-01T00:01:00.000Z'), '', '', {
      sessionId: 'earlier',
      subagentTrace: createTrace(7),
    });
    await logs.saveIterationLog(cwd, createResult(1), '', '', {
      sessionId: 'current',
      subagentTrace: createTrace(2),
    });
    const savedLogs = await logs.getIterationLogsByTask(cwd, createResult(1).task.id);
    const historyRead = Promise.withResolvers<IterationLog[]>();
    const readLogs = spyOnLogReads().mockReturnValue(historyRead.promise);
    const { terminal, press, settle } = await renderHistory(1, { cwd });

    readLogs.mockResolvedValue(savedLogs);
    await press('RETURN');
    await settle();
    historyRead.resolve(savedLogs);
    await settle();
    await press('ESCAPE');

    // The narrow history row wraps between the subagent count and its label
    expect(terminal.captureCharFrame()).toMatch(/task-001 +2 /);
  });

  test.each(['resolves', 'rejects'])(
    'keeps the open iteration when a superseded log read %s',
    async (outcome) => {
      const createLog = (iteration: number, model: string): IterationLog => {
        const result = createResult(iteration);
        return {
          metadata: {
            ...result,
            taskId: result.task.id,
            taskTitle: result.task.title,
            model,
          },
          stdout: '',
          stderr: '',
          filePath: '',
        };
      };
      const firstRead = Promise.withResolvers<IterationLog[]>();
      const readLogs = spyOnLogReads().mockResolvedValue([]);
      const { terminal, press, settle } = await renderHistory(2);

      readLogs.mockReturnValue(firstRead.promise);
      await press('RETURN');
      readLogs.mockResolvedValue([createLog(2, 'second-model')]);
      await press('ESCAPE');
      await press('ARROW_DOWN');
      await press('RETURN');
      await settle();
      expect(terminal.captureCharFrame()).toContain('second-model');

      if (outcome === 'resolves') firstRead.resolve([createLog(1, 'first-model')]);
      else firstRead.reject(new Error('read failed'));
      await settle();

      expect(terminal.captureCharFrame()).toContain('second-model');
      expect(terminal.captureCharFrame()).not.toContain('first-model');
    }
  );
});
