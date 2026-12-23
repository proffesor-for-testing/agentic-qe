// publish-fault.mjs — preloaded with `node --import` into the real run-bench.mjs
// CLI (#1632). Places one deterministic fault at the run-record publication
// boundary by patching node:fs and syncing the builtin ESM exports, so the
// bench's own `import { … } from 'node:fs'` bindings see the patch. Test-only.
//
// BENCH_FAULT_DIR  only files in this directory are affected, and never the
//                  spend ledger (`*.ledger.jsonl`)
// BENCH_FAULT      torn-write          write the first 37 bytes of the record, then SIGKILL
//                  write-fails         write the first 37 bytes, then throw ENOSPC
//                  kill-before-rename  SIGKILL just before the rename into place
//                  kill-after-rename   SIGKILL just after the rename into place
//                  rename-fails        the rename into place throws EACCES
//
// The write faults hook every route a record can take to disk: writeFileSync by
// path (truncating the destination first, as the real call does) and
// writeFileSync/writeSync on a descriptor opened in the directory.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, resolve } from 'node:path';

const FAULT = process.env.BENCH_FAULT;
const DIR = process.env.BENCH_FAULT_DIR ? resolve(process.env.BENCH_FAULT_DIR) : null;
const PARTIAL = 37;
const orig = { openSync: fs.openSync, writeSync: fs.writeSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, closeSync: fs.closeSync };
const fds = new Set();

const inScope = (p) => typeof p === 'string' && DIR != null && dirname(resolve(p)) === DIR && !p.endsWith('.ledger.jsonl');
const kill = () => { process.kill(process.pid, 'SIGKILL'); };
const errno = (code, syscall, path) => Object.assign(new Error(`${code}: injected ${syscall} fault, '${path}'`), { code, syscall, path });
const bytes = (data) => (typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength));

function partialThenFault(fd, data, label) {
  orig.writeSync(fd, bytes(data).subarray(0, PARTIAL));
  if (FAULT === 'torn-write') kill();
  throw errno('ENOSPC', 'write', label);
}

if (FAULT && DIR) {
  const writeFault = FAULT === 'torn-write' || FAULT === 'write-fails';
  fs.openSync = function openSync(path, ...rest) {
    const fd = orig.openSync.call(this, path, ...rest);
    if (inScope(path)) fds.add(fd);
    return fd;
  };
  fs.closeSync = function closeSync(fd) { fds.delete(fd); return orig.closeSync.call(this, fd); };
  if (writeFault) {
    fs.writeFileSync = function writeFileSync(target, data, ...rest) {
      if (typeof target === 'number' && fds.has(target)) return partialThenFault(target, data, `fd ${target}`);
      if (inScope(target)) return partialThenFault(orig.openSync(target, 'w'), data, target);
      return orig.writeFileSync.call(this, target, data, ...rest);
    };
    fs.writeSync = function writeSync(fd, data, ...rest) {
      if (fds.has(fd)) return partialThenFault(fd, data, `fd ${fd}`);
      return orig.writeSync.call(this, fd, data, ...rest);
    };
  }
  fs.renameSync = function renameSync(from, to) {
    if (!inScope(to)) return orig.renameSync.call(this, from, to);
    if (FAULT === 'kill-before-rename') kill();
    if (FAULT === 'rename-fails') throw errno('EACCES', 'rename', to);
    orig.renameSync.call(this, from, to);
    if (FAULT === 'kill-after-rename') kill();
  };
  syncBuiltinESMExports();
}
