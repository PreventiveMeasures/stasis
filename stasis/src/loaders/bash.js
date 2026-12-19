// A .sh/.bash ref inside the bundle root must resolve to an in-set script, else it's `missing`; others are dropped.

import { applyToDir, collectFromDisk, isFileIn, utf8Of } from './paths.js'

// Only blanks after the anchor: a newline is an anchor itself, and `\s*` there re-scanned each newline run (quadratic).
const COMMAND_START = String.raw`(?:^|\n|;|&&|\|\||\x60|\$\()[ \t]*(?:(?:then|do|else|elif|if|while|until|exec|time|!)[ \t]+)*`
// The capture excludes backtick, `(` and `)` so a ref in a command substitution doesn't swallow its closing delimiter.
const REF = String.raw`["']?([^\s"';&|#\x60()]+)["']?`
const SOURCE_RE = new RegExp(String.raw`${COMMAND_START}(?:source|\.)\s+${REF}`, 'gu')
const EXEC_RE = new RegExp(String.raw`${COMMAND_START}(?:/usr/bin/env\s+|/bin/|/usr/bin/)?(?:ba)?sh\s+${REF}`, 'gu')
const DIRECT_RE = new RegExp(String.raw`${COMMAND_START}["']?(\.\.?/[^\s"';&|#\x60()]+\.(?:sh|bash))["']?`, 'gu')
const COMMENT_RE = /^# Depends on: ([^ ]+\.(?:sh|bash))( |$)/gmu
// Pins a dynamically sourced (`$VAR`) file; `source=/dev/null` is shellcheck's "don't follow". Its leading `SCRIPTDIR`
// is the script's directory, as shellcheck reads it.
const SHELLCHECK_SOURCE_RE = /#\s*shellcheck\s[^\n]*?\bsource=["']?([^\s"'#]+)["']?/gu
const SCRIPTDIR_RE = /^SCRIPTDIR(?=\/)/u

export function extractBashCalls(content) {
  const calls = new Set()
  for (const re of [SOURCE_RE, EXEC_RE, DIRECT_RE, COMMENT_RE, SHELLCHECK_SOURCE_RE]) {
    for (const [, ref] of content.matchAll(re)) {
      const call = re === SHELLCHECK_SOURCE_RE ? ref.replace(SCRIPTDIR_RE, '.') : ref
      if (!call.includes('$') && !call.startsWith('-') && call !== '/dev/null') calls.add(call)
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
  const sibling = resolveRel(ref)
  if (present(sibling)) return sibling
  // Bash and shellcheck take it from the cwd, so the root's.
  const fromRoot = applyToDir('', ref.split('/'))
  if (present(fromRoot)) return fromRoot
  // Existence deferred to the caller.
  if (ref.includes('/')) return sibling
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
