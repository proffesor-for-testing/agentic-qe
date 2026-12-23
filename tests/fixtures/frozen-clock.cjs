// Explicit --require preload for tests/integration/mcp/session-journal-stdio.test.ts
// (#1510): freezes Date.now() in the child only, so overlapping calls share a
// wall-clock millisecond. Timers use the monotonic clock and keep working.
const frozen = Date.now();
Date.now = () => frozen;
