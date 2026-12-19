// A .sh/.bash ref inside the bundle root must resolve to an in-set script, else it's `missing`; others are dropped.

import { applyToDir, collectFromDisk, isFileIn, utf8Of } from './paths.js'

// Where a command starts: a line, a list (`;`, `&&`, `||`, `&`, `|`), a substitution, a subshell or brace group, a
// `case` arm's `)`, and past the keywords that open a command there (`if x; then source ./y`, `while ...; do ./z.sh`).
// Only blanks after an anchor: a newline is an anchor itself, and `\s*` there re-scanned each newline run (quadratic).
const COMMAND_START = String.raw`(?:^|\n|;|&&?|\|\|?|\x60|\$?\(|\)|\{[ \t])[ \t]*(?:(?:then|do|else|elif|if|while|until|exec|time|!)[ \t]+)*`
// The capture excludes backtick, `(` and `)` so a ref in a command substitution doesn't swallow its closing delimiter.
const SOURCE_RE = new RegExp(`${COMMAND_START}(?:source|\\.)\\s+["']?([^\\s"';&|#\x60()]+)["']?`, 'gu')
const EXEC_RE = new RegExp(`${COMMAND_START}(?:\\/usr\\/bin\\/env\\s+|\\/bin\\/|\\/usr\\/bin\\/)?(?:ba)?sh\\s+["']?([^\\s"';&|#\x60()]+)["']?`, 'gu')
const DIRECT_RE = new RegExp(`${COMMAND_START}["']?(\\.\\.?\\/[^\\s"';&|#\x60()]+\\.(?:sh|bash))["']?`, 'gu')
const COMMENT_RE = /^# Depends on: ([^ ]+\.(?:sh|bash))( |$)/gmu
// Pins a dynamically sourced (`$VAR`) file; `source=/dev/null` is shellcheck's "don't follow". Its leading `SCRIPTDIR`
// is the script's directory, as shellcheck reads it.
const SHELLCHECK_SOURCE_RE = /#\s*shellcheck\s[^\n]*?\bsource=["']?([^\s"'#]+)["']?/gu
const SCRIPTDIR_RE = /^SCRIPTDIR(?=\/)/u
// So a comment's prose (`# (run ./setup.sh first)`) runs no script; the two comment forms above read them.
const COMMENT_LINE_RE = /^[ \t]*#.*$/gmu

export function extractBashCalls(content) {
  const calls = new Set()
  const code = content.replace(COMMENT_LINE_RE, '')
  for (const [re, text] of [[SOURCE_RE, code], [EXEC_RE, code], [DIRECT_RE, code], [COMMENT_RE, content], [SHELLCHECK_SOURCE_RE, content]]) {
    for (const [, match] of text.matchAll(re)) {
      const ref = re === SHELLCHECK_SOURCE_RE ? match.replace(SCRIPTDIR_RE, '.') : match
      if (!ref.includes('$') && !ref.startsWith('-') && ref !== '/dev/null') calls.add(ref)
    }
  }
  return [...calls]
}

export function resolveBashCall(ref, fromFile, { knownFiles, baseDir } = {}) {
  const present = (p) => Boolean(p) && isFileIn(p, knownFiles, baseDir)
  // Null when it escapes baseDir or names baseDir itself.
  const resolveRel = (r) => applyToDir(fromFile, r.split('/')) || null

  // An absolute path only if the project has it, so `/etc/...` is dropped.
  if (ref.startsWith('/')) {
    const stripped = ref.replace(/^\/+/u, '')
    return present(stripped) ? stripped : null
  }
  // Existence deferred to the caller. Bash (and shellcheck) takes such a path from the cwd, so one absent beside the
  // script may be the project root's.
  if (ref.includes('/')) {
    const beside = resolveRel(ref)
    if (present(beside)) return beside
    const fromRoot = applyToDir('', ref.split('/'))
    return present(fromRoot) ? fromRoot : beside
  }

  const sibling = resolveRel(ref)
  if (present(sibling)) return sibling
  if (sibling !== ref && present(ref)) return ref
  return knownFiles?.values().find((known) => known.slice(known.lastIndexOf('/') + 1) === ref) ?? null
}

export function buildBashTree(sources) {
  const knownFiles = new Set(sources.keys())
  const resolutions = new Map()
  const missing = []
  for (const [path, content] of sources) {
    const specMap = new Map()
    for (const ref of extractBashCalls(content)) {
      // A slash ref resolves unchecked, so a target not in knownFiles is a genuine dangling dep.
      const target = resolveBashCall(ref, path, { knownFiles })
      if (target && knownFiles.has(target)) {
        if (target !== path) specMap.set(ref, target)
      } else if (target && (ref.endsWith('.sh') || ref.endsWith('.bash'))) {
        console.warn(`[loader.bash] Missing file: ${ref} from ${path}`)
        missing.push({ spec: ref, from: path })
      }
    }
    resolutions.set(path, specMap)
  }
  return { sources, resolutions, missing }
}

// A slash ref can resolve to a directory (`source ./lib`).
const BASH_FILES = {
  decode: utf8Of('Shell script'),
  skipped: { ENOENT: '[loader.bash] Missing file', EISDIR: '[loader.bash] Skipping directory reference' },
}

export async function collectBashFilesFromDisk(baseDir, entries) {
  return collectFromDisk(baseDir, entries, BASH_FILES, (relPath, content) =>
    extractBashCalls(content).map((ref) => resolveBashCall(ref, relPath, { baseDir })).filter(Boolean))
}
