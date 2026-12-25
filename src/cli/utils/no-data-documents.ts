/**
 * Honest no-data documents for machine-readable CLI output (#1704).
 *
 * When a command finds nothing to work on it still prints one document, in
 * the same shape as a normal result, with nulls instead of invented zeros and
 * the same no-data markers `aqe coverage -F json` uses (#1685): measured:
 * false, reason 'no-source-files', totalFiles 0 and a warning.
 *
 * @module cli/utils/no-data-documents
 */

interface NoDataMarkers<R extends string> {
  measured: false;
  reason: R;
  totalFiles: 0;
  target: string;
  warning: string;
}

function noSourceFiles(target: string, consequence: string): NoDataMarkers<'no-source-files'> {
  return {
    measured: false,
    reason: 'no-source-files',
    totalFiles: 0,
    target,
    warning: `No source files found under the target, so ${consequence}.`,
  };
}

/** `aqe test generate` with no source files: no tests, no estimate. */
export function testGenerationNoSourcesDocument(target: string) {
  return {
    tests: [] as never[],
    coverageEstimate: null,
    patternsUsed: [] as string[],
    ...noSourceFiles(target, 'no tests were generated'),
  };
}

/** `aqe code complexity` with no source files: nothing measured. */
export function complexityNoSourcesDocument(target: string) {
  return {
    filesAnalyzed: 0,
    aggregate: {
      totalCyclomatic: null,
      avgCyclomatic: null,
      maxCyclomatic: null,
      estimatedBugs: null,
      highComplexityFiles: null,
    },
    files: [] as never[],
    ...noSourceFiles(target, 'no complexity was measured'),
  };
}

/** `aqe test execute` with no test files: nothing ran, so no counts exist. */
export function testRunNoTestsDocument(target: string) {
  const markers: NoDataMarkers<'no-test-files'> = {
    measured: false,
    reason: 'no-test-files',
    totalFiles: 0,
    target,
    warning: 'No test files found under the target, so no tests were run.',
  };
  return {
    runId: null,
    passed: null,
    failed: null,
    skipped: null,
    duration: null,
    tests: [] as never[],
    ...markers,
  };
}
