import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CLIContext } from '../../../../src/cli/handlers/interfaces.js';

vi.mock('../../../../src/cli/utils/workflow-parser.js', () => ({
  parsePipelineFile: () => ({
    success: true, errors: [],
    workflow: { id: 'example', name: 'Example', description: '', version: '1', steps: [{}] },
  }),
  validatePipeline: vi.fn(),
  describeCronSchedule: vi.fn(),
}));

import { createPipelineCommand } from '../../../../src/cli/commands/pipeline.js';
import { createWorkflowCommand } from '../../../../src/cli/commands/workflow.js';

afterEach(() => vi.restoreAllMocks());

describe('waited workflow command exit status', () => {
  it.each(['failed', 'cancelled'] as const)('pipeline run --wait exits unsuccessfully on %s', async status => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;
    const context = {
      workflowOrchestrator: {
        executeWorkflow: async () => ({ success: true, value: 'execution-1' }),
        getWorkflowStatus: () => ({ status, completedSteps: [], failedSteps: [], skippedSteps: [] }),
      },
    } as unknown as CLIContext;
    await createPipelineCommand(context, exit, async () => true).parseAsync(
      ['run', 'example', '--wait'], { from: 'user' },
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('workflow run --watch exits unsuccessfully when the run fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;
    const context = {
      workflowOrchestrator: {
        getWorkflow: () => ({}),
        executeWorkflow: async () => ({ success: true, value: 'execution-1' }),
        getWorkflowStatus: () => ({
          status: 'failed', progress: 0, currentSteps: [], completedSteps: [],
          failedSteps: ['first'], skippedSteps: [], error: 'parallel_output_conflict',
          startedAt: new Date(),
        }),
      },
    } as unknown as CLIContext;
    await createWorkflowCommand(context, exit, async () => true).parseAsync(
      ['run', 'example.yaml', '--watch'], { from: 'user' },
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  /** #1708: a run whose only measuring stage measured nothing. */
  const notMeasuredStatus = () => ({
    status: 'completed', progress: 100, currentSteps: [], completedSteps: ['visual'],
    failedSteps: [], skippedSteps: [], startedAt: new Date(), duration: 5,
    stepResults: new Map([['visual', { stepId: 'visual', status: 'completed', output: {
      status: 'not-measured', notMeasured: 1, message: 'Visual tests NOT MEASURED for 1 of 1',
      results: [{ notMeasuredReason: 'Screenshot not captured' }],
    } }]]),
  });

  it('#1708: workflow run --watch reports a completed but unmeasured run and exits unsuccessfully', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;
    const context = {
      workflowOrchestrator: {
        getWorkflow: () => ({}),
        executeWorkflow: async () => ({ success: true, value: 'execution-1' }),
        getWorkflowStatus: notMeasuredStatus,
      },
    } as unknown as CLIContext;
    await createWorkflowCommand(context, exit, async () => true).parseAsync(
      ['run', 'example.yaml', '--watch'], { from: 'user' },
    );
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('not fully measured');
    expect(out).not.toContain('Workflow completed successfully');
    expect(out).toContain('visual: not-measured, 1 not measured');
    expect(out).toContain('- Screenshot not captured');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('#1708: pipeline run --wait shows the same measurement summary and exits unsuccessfully', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;
    const context = {
      workflowOrchestrator: {
        executeWorkflow: async () => ({ success: true, value: 'execution-1' }),
        getWorkflowStatus: notMeasuredStatus,
      },
    } as unknown as CLIContext;
    await createPipelineCommand(context, exit, async () => true).parseAsync(
      ['run', 'example', '--wait'], { from: 'user' },
    );
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('Measurement: not-measured');
    expect(out).toContain('- Screenshot not captured');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('#1708: workflow run --watch still exits 0 when nothing reports a measurement', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.fn(async () => undefined) as unknown as (code: number) => Promise<never>;
    const context = {
      workflowOrchestrator: {
        getWorkflow: () => ({}),
        executeWorkflow: async () => ({ success: true, value: 'execution-1' }),
        getWorkflowStatus: () => ({ ...notMeasuredStatus(), stepResults: new Map() }),
      },
    } as unknown as CLIContext;
    await createWorkflowCommand(context, exit, async () => true).parseAsync(
      ['run', 'example.yaml', '--watch'], { from: 'user' },
    );
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Workflow completed successfully');
    expect(exit).toHaveBeenCalledWith(0);
  });
});
