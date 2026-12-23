/**
 * ABOUTME: Runtime tests for opening iteration details from the RunApp history view.
 * Drives the real component with OpenTUI's in-memory renderer and mock key input.
 */

import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot } from '@opentui/react';
import { createTestRenderer } from '@opentui/core/testing';
import { RunApp, type RunAppProps } from '../../src/tui/components/RunApp.js';
import type { EngineEventListener, ExecutionEngine, IterationResult } from '../../src/engine/index.js';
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
  const terminal = await createTestRenderer({ width: 160, height: 48 });
  const root = createRoot(terminal.renderer);
  cleanups.push(() => {
    act(() => root.unmount());
    terminal.renderer.destroy();
  });
  const drillDown = mock((_iteration: IterationResult) => {});
  const task = createTrackerTask();

  await act(async () => {
    root.render(
      createElement(RunApp, {
        engine,
        cwd: '/nonexistent/ralph-iteration-drilldown',
        initialTasks: [task],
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
        result: {
          iteration,
          status: 'completed',
          task,
          taskCompleted: true,
          agentResult: createSuccessfulExecution('completed'),
          durationMs: 1,
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
        },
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

  await press('v');
  expect(terminal.captureCharFrame()).toContain('Iteration 1 of 10');

  return { terminal, press, drillDown };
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
});
