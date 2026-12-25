#!/usr/bin/env node
/**
 * Scripted stdio MCP server for the goldens refresh tests (#1686).
 *
 * Each tool answers its first call with a valid success and, from the second
 * call on (the --update replay, which runs in a fresh server process), with
 * the behaviour its name selects:
 *   stable_tool    the same response
 *   exit_tool      the server exits without replying
 *   hang_tool      no reply at all (request timeout)
 *   iserror_tool   the same payload with an inconsistent isError: true
 *   drift_tool     a valid response with changed data
 *   firstbad_tool  the FIRST call is the inconsistent one, the replay is valid
 *
 * Calls are counted per tool in $FAKE_MCP_STATE/<tool>.count, so the count
 * survives the fresh process each observation starts.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const TOOLS = ['stable_tool', 'exit_tool', 'hang_tool', 'iserror_tool', 'drift_tool', 'firstbad_tool'];
const STATE = process.env.FAKE_MCP_STATE;
if (!STATE) { console.error('FAKE_MCP_STATE is required'); process.exit(2); }

function nextCall(tool) {
  const file = join(STATE, `${tool}.count`);
  const n = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;
  writeFileSync(file, String(n));
  return n;
}

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const toolResult = (id, payload, isError) => send({ id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError ? { isError } : {}) } });

function callTool(id, name) {
  if (!TOOLS.includes(name)) return send({ id, error: { code: -32602, message: `unknown tool ${name}` } });
  const n = nextCall(name);
  const ok = { success: true, data: { value: 1 } };
  if (name === 'firstbad_tool') return toolResult(id, ok, n === 1);
  if (n === 1 || name === 'stable_tool') return toolResult(id, ok);
  if (name === 'exit_tool') process.exit(3);
  if (name === 'hang_tool') return undefined;
  if (name === 'iserror_tool') return toolResult(id, ok, true);
  return toolResult(id, { success: true, data: { value: 2 } });
}

createInterface({ input: process.stdin }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  else if (message.method === 'tools/list') send({ id: message.id, result: { tools: TOOLS.map(name => ({ name, description: `fake ${name}`, inputSchema: { type: 'object', properties: {} } })) } });
  else if (message.method === 'tools/call') callTool(message.id, message.params?.name);
  else send({ id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } });
}).on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
