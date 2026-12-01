// Strict TOML 1.0 (Cargo.toml, Cargo.lock, foundry.toml): what isn't TOML is a TomlError, never a guessed value.

import { TomlError, parseToml } from '@preventive/lockfile/toml.js'

export { TomlError }

export function splitTopLevel(text) {
  const parts = []
  let depth = 0
  let start = 0
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (ch === '\\') i++
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

// Tables are null-prototype objects; an integer past 2^53 is a BigInt.
export const readToml = (text, file = null) => nameErrors(file, () => parseToml(text))

export function nameErrors(file, read, classes = [TomlError]) {
  try {
    return read()
  } catch (err) {
    if (file === null || !classes.some((c) => err instanceof c)) throw err
    throw Object.assign(new err.constructor(`${file}: ${err.message}`), err)
  }
}

// A TomlFloat or TomlDateTime is an object too.
export const isTomlTable = (value) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === null
