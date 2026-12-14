'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { spawnSync } = childProcess;
const logPath = process.env.QE_BROWSER_EVAL_CALL_LOG;

// The preload runs in both batch.js and the assert.js subprocess it starts.
if (logPath) {
  const stub = JSON.parse(process.env.QE_BROWSER_EVAL_STUB || 'null');
  childProcess.spawnSync = (command, args, options) => {
    if (command !== 'vibium') return spawnSync(command, args, options);

    const operation = args.find((arg) => !arg.startsWith('--'));
    fs.appendFileSync(logPath, `${operation}\n`);
    if (stub === null) return spawnSync(command, args, options);

    const response = Object.hasOwn(stub, operation) ? stub[operation] : undefined;
    return response ?? { status: 1, stdout: '', stderr: `Unexpected Vibium call: ${operation}` };
  };
}

function runRecordedCli(script, args, stub = null) {
  if (script !== 'assert.js' && script !== 'batch.js') {
    throw new Error(`Unsupported recorded browser script: ${script}`);
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qe-browser-eval-'));
  try {
    const callLog = path.join(directory, 'calls');
    fs.writeFileSync(callLog, '');
    const preload = __filename.split(path.sep).join('/');
    const nodeOptions = [process.env.NODE_OPTIONS, `--require ${JSON.stringify(preload)}`];
    const result = spawnSync(process.execPath, [path.join(__dirname, '../scripts', script), ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions.filter(Boolean).join(' '),
        QE_BROWSER_EVAL_CALL_LOG: callLog,
        QE_BROWSER_EVAL_STUB: JSON.stringify(stub),
      },
    });
    if (result.error) throw result.error;
    if (result.status === null || !result.stdout.trim()) {
      throw new Error(`${script} did not emit an envelope: ${result.stderr || result.signal}`);
    }

    const engineCalls = fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean);
    const envelope = JSON.parse(result.stdout);
    const failedStep = envelope.output.batch?.failedStep;
    const prefix = 'assert step failed: ';
    const childJson = failedStep?.action === 'assert' && failedStep.error.startsWith(prefix)
      ? failedStep.error.slice(prefix.length)
      : '';
    const postcondition = childJson.startsWith('{')
      ? JSON.parse(childJson).output.assert?.results?.[0]
      : undefined;
    return { exitCode: result.status, engineCallCount: engineCalls.length, engineCalls, postcondition, envelope };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const [script, ...args] = process.argv.slice(2);
  const result = runRecordedCli(script, args);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.exitCode;
}

module.exports = { runRecordedCli };
