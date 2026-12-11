/**
 * Files a SKILL.md references, for the skill eval prompt (#1547, eval plan A1).
 *
 * A reference is either a markdown link `[text](relative/path.md)` or a
 * backticked relative path that contains a directory separator
 * (`steps/01-flag-detection.md`). Bare backticked names such as
 * `config.json` or `run-history.json` are not treated as references: in the
 * repo's skills they name runtime data, not instructions.
 *
 * Every reference is confined to the skill's own directory: absolute paths,
 * URLs, `..` escapes and symlinks that resolve outside the directory are
 * rejected, as are hardlinked files and files that cannot be read. Only text
 * files (.md, .txt, .yaml, .yml, .json) are accepted.
 * References are followed one level deep (no recursion into referenced files).
 *
 * @module validation/skill-eval-references
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  ConfinedReadError,
  readConfinedTextSync,
  type ConfinedReadReason,
} from '../shared/io/confined-read.js';
import { toErrorMessage } from '../shared/error-utils.js';

/** File extensions accepted as skill references (lower case). */
export const REFERENCE_EXTENSIONS: readonly string[] = ['.md', '.txt', '.yaml', '.yml', '.json'];

/** Referenced files larger than this are skipped without being read. */
export const MAX_REFERENCE_FILE_BYTES = 1024 * 1024;

/** A reference that resolved to a readable text file inside the skill directory. */
export interface ResolvedSkillReference {
  /** Path relative to the skill directory, POSIX separators, as named in SKILL.md (normalised). */
  relPath: string;
  /** Absolute real path of the file. */
  absPath: string;
  /** File content as read (UTF-8, not yet normalised). */
  content: string;
}

/** A reference that was not included, and why. */
export interface SkippedSkillReference {
  /** The reference as written in SKILL.md. */
  ref: string;
  reason: string;
}

const MARKDOWN_LINK_RE = /\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const BACKTICK_PATH_RE = /`([^`\s]+\/[^`\s]*)`/g;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function cleanCandidate(raw: string): string | null {
  let ref = raw.split('#')[0].split('?')[0];
  if (ref.length === 0) return null;
  if (URL_SCHEME_RE.test(ref) || ref.startsWith('//')) return null;
  try {
    ref = decodeURIComponent(ref);
  } catch {
    // keep the raw form if it is not valid percent-encoding
  }
  return ref;
}

/**
 * Candidate references in `body`, in order of first mention, exact duplicates
 * removed. URLs and fragment-only links are dropped; absolute and `..` paths
 * are kept so {@link resolveSkillReferences} can report why it rejects them.
 */
export function extractReferenceCandidates(body: string): string[] {
  const hits: Array<{ index: number; ref: string }> = [];
  for (const m of body.matchAll(MARKDOWN_LINK_RE)) {
    const ref = cleanCandidate(m[1]);
    if (ref) hits.push({ index: m.index ?? 0, ref });
  }
  for (const m of body.matchAll(BACKTICK_PATH_RE)) {
    const ref = cleanCandidate(m[1]);
    if (ref) hits.push({ index: m.index ?? 0, ref });
  }
  hits.sort((a, b) => a.index - b.index);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const { ref } of hits) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push(ref);
  }
  return out;
}

function isInside(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return (
    rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

const CONFINED_REASON_TEXT: Record<ConfinedReadReason, string> = {
  'not-found': 'file not found',
  'not-a-file': 'not a regular file',
  'outside-project-root': 'resolves outside the skill directory',
  unreadable: 'unreadable',
  'too-large': `larger than ${MAX_REFERENCE_FILE_BYTES} bytes`,
  'changed-during-read': 'changed while being read',
  hardlinked: 'hardlinked file (more than one link) refused',
};

/**
 * Resolve the references in a SKILL.md `body` against `skillDir` and read them.
 * Returns accepted files (deduped by real path, first mention wins) and the
 * references that were skipped with a reason. Never throws for a bad reference.
 *
 * Content is read with readConfinedFileSync (#1161/#1186): the opened
 * descriptor must be a regular file inside the skill directory, hardlinked
 * files are refused (a path check cannot confine a hardlink), and the bytes
 * come from the descriptor that was validated.
 */
export function resolveSkillReferences(
  skillDir: string,
  body: string
): { files: ResolvedSkillReference[]; skipped: SkippedSkillReference[] } {
  const files: ResolvedSkillReference[] = [];
  const skipped: SkippedSkillReference[] = [];
  const seenReal = new Set<string>();
  const realSkillDir = fs.realpathSync(skillDir);
  const skillMdReal = path.join(realSkillDir, 'SKILL.md');
  const extOk = (p: string) => REFERENCE_EXTENSIONS.includes(path.extname(p).toLowerCase());

  for (const ref of extractReferenceCandidates(body)) {
    const skip = (reason: string) => skipped.push({ ref, reason });

    if (path.isAbsolute(ref) || path.win32.isAbsolute(ref) || ref.startsWith('~')) {
      skip('absolute path not allowed');
      continue;
    }
    const lexical = path.resolve(realSkillDir, ref);
    if (!isInside(realSkillDir, lexical)) {
      skip('resolves outside the skill directory');
      continue;
    }
    let real: string;
    try {
      real = fs.realpathSync(lexical);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      skip(code === 'ENOENT' || code === 'ENOTDIR' ? 'file not found' : `unreadable (${code})`);
      continue;
    }
    if (!isInside(realSkillDir, real)) {
      skip('resolves outside the skill directory (symlink)');
      continue;
    }
    if (real === skillMdReal) {
      skip('SKILL.md itself');
      continue;
    }
    if (!extOk(lexical) || !extOk(real)) {
      skip(`file type not allowed (allowed: ${REFERENCE_EXTENSIONS.join(', ')})`);
      continue;
    }
    if (seenReal.has(real)) continue; // duplicate of an earlier mention

    let content: string;
    try {
      content = readConfinedTextSync(lexical, {
        projectRoot: realSkillDir,
        hardlinks: 'refuse',
        maxBytes: MAX_REFERENCE_FILE_BYTES,
      });
    } catch (error) {
      if (error instanceof ConfinedReadError) {
        const base = CONFINED_REASON_TEXT[error.reason] ?? error.reason;
        skip(error.reason === 'unreadable' ? `${base} (${error.code})` : base);
      } else {
        skip(`unreadable (${toErrorMessage(error)})`);
      }
      continue;
    }
    seenReal.add(real);
    files.push({
      relPath: path.relative(realSkillDir, lexical).split(path.sep).join('/'),
      absPath: real,
      content,
    });
  }
  return { files, skipped };
}
