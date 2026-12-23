/**
 * Agentic QE v3 - Task Command Handler
 *
 * Handles the 'aqe task' command group for task management.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import {
  ICommandHandler,
  CLIContext,
  getStatusColor,
  formatDuration,
} from './interfaces.js';
import type { TaskType } from '../../coordination/queen-coordinator.js';
import { ALL_DOMAINS, DomainName, Priority, invalidPriorityMessage, isDomainName, isPriority } from '../../shared/types/index.js';
import { createTimedSpinner } from '../utils/progress.js';
import { parseJsonOption } from '../helpers/safe-json.js';
import { validateIndexTaskPayload } from '../../domains/code-intelligence/index-path-guard.js';
import { type OutputFormat, writeOutput, toJSON } from '../utils/ci-output.js';
import { taskResultLines } from '../utils/task-result.js';
import { requireInitializedProject } from '../helpers/require-initialized.js';

// ============================================================================
// Task Handler
// ============================================================================

/**
 * What a completed task's result says it could not check (#1135, #1052):
 * `incompleteChecks`, or a top-level status of incomplete/failed with its reason.
 * #1228: a result whose top-level status is not-measured or partial (part of what was
 * asked was not measured) is not a clean run either. `measured: false` alone is not
 * flagged: analyze-coverage sets it for caller-supplied coverage it did analyze.
 */
export function incompleteResultReasons(result: unknown): string[] {
  if (!result || typeof result !== 'object') return [];
  const { status, error, incompleteChecks, message, notMeasuredReason } = result as Record<string, unknown>;
  const reasons = Array.isArray(incompleteChecks) ? incompleteChecks.filter((reason): reason is string => typeof reason === 'string') : [];
  if (reasons.length === 0 && (status === 'incomplete' || status === 'failed')) {
    reasons.push(typeof error === 'string' ? error : `result status is ${status}`);
  }
  if (reasons.length === 0 && (status === 'not-measured' || status === 'partial')) {
    const why = [message, notMeasuredReason].find((text): text is string => typeof text === 'string');
    reasons.push(why ?? `result status is ${status}`);
  }
  return reasons;
}

export class TaskHandler implements ICommandHandler {
  readonly name = 'task';
  readonly description = 'Manage QE tasks';

  private cleanupAndExit: (code: number) => Promise<never>;
  private ensureInitialized: () => Promise<boolean>;

  constructor(
    cleanupAndExit: (code: number) => Promise<never>,
    ensureInitialized: () => Promise<boolean>
  ) {
    this.cleanupAndExit = cleanupAndExit;
    this.ensureInitialized = ensureInitialized;
  }

  register(program: Command, context: CLIContext): void {
    const taskCmd = program
      .command('task')
      .description(this.description);

    // task submit
    taskCmd
      .command('submit <type>')
      .description('Submit a task to the Queen Coordinator')
      .option('-p, --priority <priority>', 'Task priority (p0|p1|p2|p3)', 'p1')
      .option('-d, --domain <domain>', 'Target domain')
      .option('-t, --timeout <ms>', 'Task timeout in ms', '300000')
      .option('--payload <json>', 'Task payload as JSON', '{}')
      .option('--wait', 'Wait for task completion (required: CLI tasks are not persisted)')
      .option('-o, --output <file>', 'Write the full task result as JSON to a file')
      .option('--no-progress', 'Disable progress indicator')
      .action(async (type: string, options) => {
        await this.executeSubmit(type, options, context);
      });

    // task list
    taskCmd
      .command('list')
      .description('List all tasks')
      .option('-s, --status <status>', 'Filter by status')
      .option('-p, --priority <priority>', 'Filter by priority')
      .option('-d, --domain <domain>', 'Filter by domain')
      .option('-F, --format <format>', 'Output format (text|json)', 'text')
      .option('-o, --output <path>', 'Write output to file')
      .action(async (options) => {
        await this.executeList(options, context);
      });

    // task cancel
    taskCmd
      .command('cancel <taskId>')
      .description('Cancel a task')
      .action(async (taskId: string) => {
        await this.executeCancel(taskId, context);
      });

    // task status
    taskCmd
      .command('status <taskId>')
      .description('Get task status')
      .option('-F, --format <format>', 'Output format (text|json)', 'text')
      .option('-o, --output <path>', 'Write output to file')
      .action(async (taskId: string, options) => {
        await this.executeTaskStatus(taskId, options, context);
      });
  }

  private async executeSubmit(type: string, options: SubmitOptions, context: CLIContext): Promise<void> {
    // #734 D: reject an unknown domain up front instead of accepting work that
    // no domain will ever run.
    if (options.domain !== undefined && !isDomainName(options.domain)) {
      console.error(chalk.red(`\n  Unknown domain: ${options.domain}`));
      console.error(chalk.gray(`  Valid domains: ${ALL_DOMAINS.join(', ')}\n`));
      return this.cleanupAndExit(1);
    }

    // #1108: reject a priority outside the allowed set. Parity with MCP
    // `task_submit`.
    if (!isPriority(options.priority)) {
      console.error(chalk.red(`\n  ${invalidPriorityMessage(options.priority)}\n`));
      return this.cleanupAndExit(1);
    }

    // #734 C: a CLI-submitted task runs inside this process and is not
    // persisted, so a detached submit would report an ID for work that is
    // abandoned when the command exits. Refuse it rather than claim success.
    if (!options.wait) {
      console.error(chalk.red('\n  Detached task submission is not supported.'));
      console.error(chalk.gray('  Tasks submitted from the CLI run inside this process and are not persisted;'));
      console.error(chalk.gray('  the task would be abandoned when the command exits, and `aqe task status`'));
      console.error(chalk.gray('  from another process could not find it.'));
      console.error(chalk.gray('  Re-run with --wait to execute the task and report its result, or submit it'));
      console.error(chalk.gray('  through the MCP server (task_submit), which keeps a long-lived coordinator.\n'));
      return this.cleanupAndExit(1);
    }

    if (!await this.ensureInitialized()) return this.cleanupAndExit(1);

    try {
      const taskType = type as TaskType;
      const payload = parseJsonOption(options.payload, 'payload');
      const targetDomains = options.domain ? [options.domain as DomainName] : [];

      // #1075: reject a type that no domain plugin executes instead of waiting
      // out the timeout on a task that can never finish.
      const executable = context.queen!.validateTaskExecutable(taskType, targetDomains);
      if (!executable.success) {
        console.error(chalk.red(`\n  ${executable.error.message}\n`));
        return this.cleanupAndExit(1);
      }

      // #1096: same boundary check as MCP task_submit.
      const payloadError = validateIndexTaskPayload(taskType, payload);
      if (payloadError) {
        console.error(chalk.red(`\n  ${payloadError.message}\n`));
        return this.cleanupAndExit(1);
      }

      console.log(chalk.blue(`\n  Submitting task: ${taskType}\n`));

      // Use spinner for submit operation
      const spinner = options.progress !== false
        ? createTimedSpinner(`Submitting ${taskType} task`)
        : null;

      const result = await context.queen!.submitTask({
        type: taskType,
        priority: options.priority,
        targetDomains,
        payload,
        timeout: parseInt(options.timeout, 10),
      });

      if (spinner) {
        if (result.success) {
          spinner.succeed(`Task submitted successfully`);
        } else {
          spinner.fail(`Failed to submit task`);
        }
      }

      if (result.success) {
        console.log(chalk.cyan(`   ID: ${result.value}`));
        console.log(chalk.gray(`   Type: ${taskType}`));
        console.log(chalk.gray(`   Priority: ${options.priority}`));

        // If --wait flag is provided, poll for task completion with progress
        if (options.wait) {
          console.log('');
          const taskId = result.value as string;
          const waitSpinner = createTimedSpinner('Waiting for task completion');

          const timeout = parseInt(options.timeout, 10);
          const startTime = Date.now();
          let completed = false;

          while (!completed && (Date.now() - startTime) < timeout) {
            const taskStatus = context.queen!.getTaskStatus(taskId);
            if (taskStatus) {
              if (taskStatus.status === 'completed') {
                // #1135, #1052: a result that reports an incomplete or failed check is not a clean run.
                const incomplete = incompleteResultReasons(taskStatus.result);
                if (incomplete.length > 0) {
                  waitSpinner.fail(`Task completed, but its result is incomplete: ${incomplete.join('; ')}`);
                  this.printResult(taskStatus.result, options.output);
                  return this.cleanupAndExit(1);
                }
                waitSpinner.succeed('Task completed successfully');
                this.printResult(taskStatus.result, options.output);
                completed = true;
              } else if (taskStatus.status === 'failed' || taskStatus.status === 'cancelled') {
                waitSpinner.fail(`Task ${taskStatus.status}: ${taskStatus.error || 'No successful result'}`);
                return this.cleanupAndExit(1);
              } else {
                // Update spinner with progress info
                waitSpinner.spinner.text = `Task ${taskStatus.status}... (${Math.round((Date.now() - startTime) / 1000)}s)`;
              }
            }
            if (!completed) {
              await new Promise(resolve => setTimeout(resolve, 500));
            }
          }

          if (!completed) {
            waitSpinner.fail('Task timed out');
            return this.cleanupAndExit(1);
          }
        }
      } else {
        console.log(chalk.red(`   Error: ${(result as { success: false; error: Error }).error.message}`));
        return this.cleanupAndExit(1);
      }

      console.log('');

    } catch (error) {
      console.error(chalk.red('\n  Failed to submit task:'), error);
      await this.cleanupAndExit(1);
    }
  }

  /** #1228, #1146: show what a completed task returned, not only that it completed. */
  private printResult(result: unknown, outputPath?: string): void {
    console.log('');
    for (const line of taskResultLines(result)) console.log(`  ${line}`);
    if (outputPath) writeOutput(toJSON(result ?? null), outputPath);
  }

  private async executeList(options: ListOptions, context: CLIContext): Promise<void> {
    // #1498: read-only; never create a store in an uninitialized project.
    if (!requireInitializedProject({ json: options.format === 'json' })) return this.cleanupAndExit(1);
    if (!await this.ensureInitialized()) return this.cleanupAndExit(1);

    // #1117: an unvalidated filter silently matches nothing, which reads as
    // "no tasks" rather than "bad flag". Parity with `task submit`.
    if (options.priority !== undefined && !isPriority(options.priority)) {
      console.error(chalk.red(`\n  ${invalidPriorityMessage(options.priority)}\n`));
      return this.cleanupAndExit(1);
    }

    try {
      const tasks = context.queen!.listTasks({
        status: options.status as 'queued' | 'assigned' | 'running' | 'completed' | 'failed' | 'cancelled' | undefined,
        priority: options.priority as Priority | undefined,
        domain: options.domain as DomainName | undefined,
      });

      const format = (options.format || 'text') as OutputFormat;

      if (format === 'json') {
        const data = tasks.map(task => ({
          taskId: task.taskId,
          type: task.task.type,
          status: task.status,
          cancellationResultPending: task.cancellationResultPending,
          priority: task.task.priority,
          domain: task.assignedDomain || null,
          startedAt: task.startedAt?.toISOString() || null,
        }));
        writeOutput(toJSON(data), options.output);
        return;
      }

      console.log(chalk.blue(`\n  Tasks (${tasks.length})\n`));

      if (tasks.length === 0) {
        console.log(chalk.gray('  No tasks found'));
      } else {
        for (const task of tasks) {
          console.log(`  ${chalk.cyan(task.taskId)}`);
          console.log(`    Type: ${task.task.type}`);
          console.log(`    Status: ${getStatusColor(task.status)}`);
          console.log(`    Priority: ${task.task.priority}`);
          if (task.assignedDomain) {
            console.log(`    Domain: ${task.assignedDomain}`);
          }
          if (task.startedAt) {
            console.log(chalk.gray(`    Started: ${task.startedAt.toISOString()}`));
          }
          console.log('');
        }
      }

    } catch (error) {
      console.error(chalk.red('\n  Failed to list tasks:'), error);
      await this.cleanupAndExit(1);
    }
  }

  private async executeCancel(taskId: string, context: CLIContext): Promise<void> {
    // An uninitialized project has no tasks to cancel.
    if (!requireInitializedProject()) return this.cleanupAndExit(1);
    if (!await this.ensureInitialized()) return this.cleanupAndExit(1);

    try {
      const result = await context.queen!.cancelTask(taskId);

      if (result.success) {
        console.log(chalk.green(`\n  Cancellation requested: ${taskId}\n`));
        if (context.queen!.getTaskStatus(taskId)?.cancellationResultPending) {
          console.log(chalk.yellow('  Task result pending; work may continue.'));
        }
      } else {
        console.log(chalk.red(`\n  Failed to cancel task: ${(result as { success: false; error: Error }).error.message}\n`));
      }

    } catch (error) {
      console.error(chalk.red('\n  Failed to cancel task:'), error);
      await this.cleanupAndExit(1);
    }
  }

  private async executeTaskStatus(taskId: string, options: { format?: string; output?: string }, context: CLIContext): Promise<void> {
    if (!requireInitializedProject({ json: options.format === 'json' })) return this.cleanupAndExit(1);
    if (!await this.ensureInitialized()) return this.cleanupAndExit(1);

    try {
      const task = context.queen!.getTaskStatus(taskId);

      if (!task) {
        console.log(chalk.red(`\n  Task not found: ${taskId}\n`));
        return this.cleanupAndExit(1);
      }

      const format = (options.format || 'text') as OutputFormat;

      if (format === 'json') {
        const data = {
          taskId,
          type: task.task.type,
          status: task.status,
          cancellationResultPending: task.cancellationResultPending,
          priority: task.task.priority,
          domain: task.assignedDomain || null,
          agents: task.assignedAgents,
          createdAt: task.task.createdAt.toISOString(),
          startedAt: task.startedAt?.toISOString() || null,
          completedAt: task.completedAt?.toISOString() || null,
          duration: task.completedAt && task.startedAt
            ? task.completedAt.getTime() - task.startedAt.getTime()
            : null,
          error: task.error || null,
          retryCount: task.retryCount,
        };
        writeOutput(toJSON(data), options.output);
        return;
      }

      console.log(chalk.blue(`\n  Task: ${taskId}\n`));
      console.log(`  Type: ${task.task.type}`);
      console.log(`  Status: ${getStatusColor(task.status)}`);
      if (task.cancellationResultPending) {
        console.log(chalk.yellow('  Task result pending; work may continue.'));
      }
      console.log(`  Priority: ${task.task.priority}`);
      if (task.assignedDomain) {
        console.log(`  Domain: ${task.assignedDomain}`);
      }
      if (task.assignedAgents.length > 0) {
        console.log(`  Agents: ${task.assignedAgents.join(', ')}`);
      }
      console.log(`  Created: ${task.task.createdAt.toISOString()}`);
      if (task.startedAt) {
        console.log(`  Started: ${task.startedAt.toISOString()}`);
      }
      if (task.completedAt) {
        console.log(`  Completed: ${task.completedAt.toISOString()}`);
        const duration = task.completedAt.getTime() - task.startedAt!.getTime();
        console.log(`  Duration: ${formatDuration(duration)}`);
      }
      if (task.error) {
        console.log(chalk.red(`  Error: ${task.error}`));
      }
      if (task.retryCount > 0) {
        console.log(chalk.yellow(`  Retries: ${task.retryCount}`));
      }

      console.log('');

    } catch (error) {
      console.error(chalk.red('\n  Failed to get task status:'), error);
      await this.cleanupAndExit(1);
    }
  }

  getHelp(): string {
    return `
Manage QE tasks including submission, listing, and cancellation.

Usage:
  aqe task <command> [options]

Commands:
  submit <type>     Submit a task to the Queen Coordinator
  list              List all tasks
  cancel <taskId>   Cancel a task
  status <taskId>   Get task status

Submit Options:
  -p, --priority <priority>   Task priority: p0, p1, p2, p3 (default: p1)
  -d, --domain <domain>       Target domain
  -t, --timeout <ms>          Task timeout in milliseconds (default: 300000)
  --payload <json>            Task payload as JSON
  --wait                      Wait for task completion (required; CLI-submitted
                              tasks run in this process and are not persisted)
  -o, --output <file>         Write the full task result as JSON to a file
  --no-progress               Disable progress indicator

List Options:
  -s, --status <status>       Filter by status
  -p, --priority <priority>   Filter by priority
  -d, --domain <domain>       Filter by domain

Examples:
  aqe task submit generate-tests --domain test-generation --wait
  aqe task submit analyze-coverage --wait --timeout 60000
  aqe task list --status running
  aqe task status task-123
  aqe task cancel task-123
`;
  }
}

// ============================================================================
// Types
// ============================================================================

interface SubmitOptions {
  priority: string;
  domain?: string;
  timeout: string;
  payload: string;
  wait?: boolean;
  output?: string;
  progress?: boolean;
}

interface ListOptions {
  status?: string;
  priority?: string;
  domain?: string;
  format?: string;
  output?: string;
}

// ============================================================================
// Factory
// ============================================================================

export function createTaskHandler(
  cleanupAndExit: (code: number) => Promise<never>,
  ensureInitialized: () => Promise<boolean>
): TaskHandler {
  return new TaskHandler(cleanupAndExit, ensureInitialized);
}
