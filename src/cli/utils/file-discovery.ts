/**
 * Agentic QE v3 - CLI File Discovery Utility
 *
 * The implementation lives in src/shared/io/source-file-discovery.ts so the
 * MCP server and domains can expand a target the same way the CLI does
 * (#1654 CLI/MCP parity). This module keeps the CLI import path.
 */

export * from '../../shared/io/source-file-discovery.js';
