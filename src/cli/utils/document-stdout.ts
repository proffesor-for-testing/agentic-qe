/**
 * Machine-readable CLI output: stdout carries exactly one document.
 *
 * With -F json (or another document format) progress lines a command prints
 * with console.log, ours and anything printed while the fleet initializes,
 * go to stderr until the document is written, so `aqe ... -F json | jq .`
 * always parses (#995 for coverage, #1704 for test generate and code).
 *
 * @module cli/utils/document-stdout
 */

import { writeOutput } from './ci-output.js';

export interface DocumentStdout {
  /** Write the document (to stdout, or to outputPath) and restore console.log. */
  emit(content: string, outputPath?: string): void;
  /** Restore console.log without writing anything (idempotent). */
  restore(): void;
  /** Whether emit() has written a document. */
  readonly emitted: boolean;
  /** The last non-empty line rerouted to stderr (ANSI colours removed). */
  readonly lastLine: string | undefined;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * Route console.log to stderr while a machine-readable document is pending.
 * With machineFormat false nothing is rerouted and emit() is writeOutput().
 */
export function documentOnlyStdout(machineFormat: boolean): DocumentStdout {
  const stdoutLog = console.log;
  let rerouted = false;
  let emitted = false;
  let lastLine: string | undefined;
  if (machineFormat) {
    console.log = (...args: unknown[]) => {
      const line = args.map(String).join(' ').replace(ANSI, '').trim();
      if (line) lastLine = line;
      console.error(...args);
    };
    rerouted = true;
  }
  const restore = (): void => {
    if (!rerouted) return;
    console.log = stdoutLog;
    rerouted = false;
  };
  return {
    emit(content: string, outputPath?: string): void {
      restore();
      writeOutput(content, outputPath);
      emitted = true;
    },
    restore,
    get emitted() {
      return emitted;
    },
    get lastLine() {
      return lastLine;
    },
  };
}
