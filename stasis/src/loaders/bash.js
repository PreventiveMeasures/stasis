// A .sh/.bash ref inside the bundle root must resolve to an in-set script, else it's `missing`; others are dropped.

import { applyToDir, collectFromDisk, isFileIn, utf8Of } from './paths.js'

// Only blanks after the anchor: a newline is an anchor itself, and `\s*` there re-scanned each newline run (quadratic).
// The capture excludes backtick, `(` and `)` so a ref in a command substitution doesn't swallow its closing delimiter.
const SOURCE_RE = /(?:^|\n|;|&&|\|\||`|\$\()[ \t]*(?:source|\.)\s+["']?([^\s"';&|#`()]+)["']?/gu
const EXEC_RE = /(?:^|\n|;|&&|\|\||`|\$\()[ \t]*(?:\/usr\/bin\/env\s+|\/bin\/|\/usr\/bin\/)?(?:ba)?sh\s+["']?([^\s"';&|#`()]+)["']?/gu
const DIRECT_RE = /(?:^|\n|;|&&|\|\||`|\$\()[ \t]*["']?(\.\.?\/[^\s"';&|#`()]+\.(?:sh|bash))["']?/gu
const COMMENT_RE = /^# Depends on: ([^ ]+\.(?:sh|bash))( |$)/gmu
// Pins a dynamically sourced (`$VAR`) file; `source=/dev/null` is shellcheck's "don't follow".
const SHELLCHECK_SOURCE_RE = /#\s*shellcheck\s[^\n]*?\bsource=["']?([^\s"'#]+)["']?/gu

export function extractBashCalls(content) {
  const calls = new Set()
  for (const re of [SOURCE_RE, EXEC_RE, DIRECT_RE, COMMENT_RE, SHELLCHECK_SOURCE_RE]) {
    for (const [, ref] of content.matchAll(re)) {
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
  // Existence deferred to the caller.
  if (ref.includes('/')) return resolveRel(ref)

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
