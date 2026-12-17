// publish.mjs — publish one run-record atomically (#1632).
//
// The record is written to a temporary file created exclusively (O_EXCL) in the
// destination's own directory, flushed (fsync), closed, and only then renamed
// over the destination. A rename within one directory is atomic, so a reader of
// the destination sees either the complete previous record, the complete new
// one, or (on a fresh destination) no file at all — never a truncated or partly
// written record. If staging or the rename fails, the temporary file is removed
// and the previous record is left as it was; the caller gets a PublishError.
//
// Guarantee: process interruption (crash, SIGKILL) at any point. A kill between
// the exclusive create and the rename can leave a `.<name>.<pid>.<hex>.tmp` file
// next to the destination; it is never the published record. Power-loss
// durability is NOT promised: the file is flushed before the rename, but the
// directory entry is not synced.
//
// Concurrent writers to one destination: each stages its own uniquely named
// file, so the destination always holds one writer's complete record; the last
// rename wins. The record's `spend.runId` names its own entries in the shared
// append-only ledger.
import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, mkdirSync, statSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export class PublishError extends Error {
  /** @param {string} path @param {'prepare'|'stage'|'publish'} stage @param {Error} cause */
  constructor(path, stage, cause) {
    super(`${stage === 'publish' ? 'rename into place failed' : stage === 'stage' ? 'staging the record failed' : 'destination not publishable'}: ${cause?.message ?? cause}`);
    this.name = 'PublishError';
    this.path = path;
    this.stage = stage;
    this.code = cause?.code ?? null;
    this.cause = cause;
  }
}

/**
 * Refuse a destination that can never hold a record (an existing directory).
 * Cheap enough to run before a run spends anything.
 * @throws {PublishError}
 */
export function assertPublishable(path) {
  const st = statSync(path, { throwIfNoEntry: false });
  if (st?.isDirectory()) {
    throw new PublishError(path, 'prepare', Object.assign(new Error('it is a directory (EISDIR)'), { code: 'EISDIR' }));
  }
}

/**
 * Atomically replace `path` with `data`.
 * @param {string} path
 * @param {string|Uint8Array} data
 * @throws {PublishError} the destination is unchanged
 */
export function publishFile(path, data) {
  let stage = 'prepare';
  let tmp = null;
  let fd = null;
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    assertPublishable(path);
    stage = 'stage';
    tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    fd = openSync(tmp, 'wx', 0o666);
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    stage = 'publish';
    renameSync(tmp, path);
    tmp = null;
  } catch (e) {
    if (e instanceof PublishError) throw e;
    if (fd != null) { try { closeSync(fd); } catch { /* already failing */ } }
    if (tmp != null) { try { unlinkSync(tmp); } catch { /* already failing */ } }
    throw new PublishError(path, stage, e);
  }
}
