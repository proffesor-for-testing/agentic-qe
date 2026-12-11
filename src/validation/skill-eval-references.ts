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
 * rejected. Only text files (.md, .txt, .yaml, .yml, .json) are accepted.
 * References are followed one level deep (no recursion into referenced files).
 *
 * @module validation/skill-eval-references
 */

import * as fs from 'fs';
import * as path from 'path';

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

/**
 * Resolve the references in a SKILL.md `body` against `skillDir`.
 * Returns accepted files (deduped by real path, first mention wins) and the
 * references that were skipped with a reason. Never throws for a bad reference.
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
    if (!fs.existsSync(lexical)) {
      skip('file not found');
      continue;
    }
    const real = fs.realpathSync(lexical);
    if (!isInside(realSkillDir, real)) {
      skip('resolves outside the skill directory (symlink)');
      continue;
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      skip('not a regular file');
      continue;
    }
    if (real === skillMdReal) {
      skip('SKILL.md itself');
      continue;
    }
    const extOk = (p: string) => REFERENCE_EXTENSIONS.includes(path.extname(p).toLowerCase());
    if (!extOk(lexical) || !extOk(real)) {
      skip(`file type not allowed (allowed: ${REFERENCE_EXTENSIONS.join(', ')})`);
      continue;
    }
    if (stat.size > MAX_REFERENCE_FILE_BYTES) {
      skip(`larger than ${MAX_REFERENCE_FILE_BYTES} bytes`);
      continue;
    }
    if (seenReal.has(real)) continue; // duplicate of an earlier mention
    seenReal.add(real);
    files.push({
      relPath: path.relative(realSkillDir, lexical).split(path.sep).join('/'),
      absPath: real,
    });
  }
  return { files, skipped };
}
