/**
 * Requirements and contract validation task handlers.
 *
 * Extracted from task-executor.ts registerHandlers().
 * Covers: validate-requirements, validate-contracts
 */

import { readConfinedText } from '../../shared/io/confined-read.js';
import { ok, err } from '../../shared/types';
import { isCallerInputError, toError, toErrorMessage } from '../../shared/error-utils.js';
import type { TaskHandlerContext } from './handler-types';
import { discoverSourceFiles } from './handler-utils';
import { MAX_PAYLOAD_FILE_BYTES, requirePayloadPath } from '../../shared/io/payload-path-guard.js';

export function registerRequirementsHandlers(ctx: TaskHandlerContext): void {
  // Register requirements validation handler
  ctx.registerHandler('validate-requirements', async (task) => {
    const payload = task.payload as {
      requirementsPath?: string;
      generateBDD: boolean;
    };

    try {
      // #1126: list requirement files only inside the project.
      // #1681: a requirementsPath that does not exist is refused (not-found),
      // not validated as an empty, completed requirements set.
      let targetPath = process.cwd();
      if (payload.requirementsPath) {
        const confined = await requirePayloadPath('validate-requirements', 'requirementsPath', payload.requirementsPath,
          { allowDirectory: true });
        if (!confined.success) return confined;
        targetPath = confined.value;
      }
      // Look for requirements files (markdown, feature files, etc.).
      // #1697: walk requirement-document extensions, not source-code ones; a
      // directory of .md/.feature files reported 0. Files under tests/ are
      // kept: Gherkin features commonly live there.
      const reqPatterns = ['.md', '.feature', '.gherkin', '.txt', '.rst'];
      const reqFiles = await discoverSourceFiles(targetPath, {
        includeTests: true,
        extensions: reqPatterns,
      });
      // A single file path is returned as is: keep only requirement documents.
      const requirementFiles: string[] = [];
      for (const f of reqFiles) {
        if (reqPatterns.some(ext => f.endsWith(ext))) {
          requirementFiles.push(f);
        }
      }

      return ok({
        requirementsAnalyzed: requirementFiles.length,
        testable: 0,
        ambiguous: 0,
        untestable: 0,
        coverage: 0,
        bddScenarios: [],
        warning: requirementFiles.length === 0
          ? 'No requirement files (.md, .feature, .gherkin) found. Provide requirementsPath or add requirement docs.'
          : 'Requirements validation requires LLM analysis. File inventory returned — use task_orchestrate for deep analysis.',
        files: requirementFiles.map(f => f.startsWith(targetPath) ? f.slice(targetPath.length + 1) : f).slice(0, 20),
      });
    } catch (error) {
      return err(toError(error));
    }
  });

  // Register contract validation handler
  ctx.registerHandler('validate-contracts', async (task) => {
    const payload = task.payload as {
      contractPath: string;
      checkBreakingChanges: boolean;
    };

    try {
      if (!payload.contractPath) {
        return ok({
          contractPath: '',
          valid: false,
          breakingChanges: [],
          warnings: [],
          coverage: 0,
          error: 'contractPath is required. Provide a path to an OpenAPI spec, JSON Schema, or Protocol Buffer file.',
          // #1684: nothing was validated; the MCP tool reports success: false.
          contractUnreadable: true,
        });
      }

      // #1126: read only a regular file inside the project, within the size
      // limit; the result reports its line count and whether it parses. A
      // missing file keeps its valid:false result below.
      const confined = await requirePayloadPath('validate-contracts', 'contractPath', payload.contractPath,
        { allowMissing: true, maxBytes: MAX_PAYLOAD_FILE_BYTES });
      if (!confined.success) return confined;

      // Check if the contract file exists
      try {
        // #1161: read from the descriptor that was validated, not the name.
        // #1186: a hardlink cannot be confined by path, so it is refused.
        const content = await readConfinedText(confined.value, { maxBytes: MAX_PAYLOAD_FILE_BYTES, hardlinks: 'refuse' });
        const isJson = payload.contractPath.endsWith('.json');
        const isYaml = payload.contractPath.endsWith('.yaml') || payload.contractPath.endsWith('.yml');

        // Basic structural validation
        if (isJson) {
          // #1329: report the reason only; the parser message quotes the file.
          try { JSON.parse(content); } catch { throw new Error('invalid JSON'); }
        }

        return ok({
          contractPath: payload.contractPath,
          valid: true,
          format: isJson ? 'json' : isYaml ? 'yaml' : 'unknown',
          breakingChanges: [],
          warnings: [],
          linesAnalyzed: content.split('\n').length,
          note: 'Structural validation passed. For semantic contract testing, use consumer-driven contract tests.',
        });
      } catch (readErr) {
        return ok({
          contractPath: payload.contractPath,
          valid: false,
          breakingChanges: [],
          warnings: [],
          error: `Could not read or parse contract file: ${toErrorMessage(readErr)}`,
          // #1684: a file that could not be read (missing, not a regular file)
          // was never validated; the MCP tool reports success: false. A file
          // that was read but does not parse is a validation verdict.
          ...(isCallerInputError(readErr) ? { contractUnreadable: true } : {}),
        });
      }
    } catch (error) {
      return err(toError(error));
    }
  });
}
