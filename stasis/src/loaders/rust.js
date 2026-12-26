import { isUtf8 } from 'node:buffer'
import { join, posix, relative } from 'node:path'

import { diskHost } from '@exodus/stasis-core/host'
import { assertRealPathWithinBase, importTargetFiles, memoized, nestedMap, relativeEscapes, toPosix, upsert } from '@exodus/stasis-core/util'
import { isFile } from '../resolve-typescript.js'
import { TARGET_CFG_KEYS, TARGET_UNIT, VENDOR_DIR, cfgName, createCargoContext, evalCfg, evalCfgKey, isTestTargetPath, normName, normalizeCfg, normalizeRel } from './cargo.js'
import { isFileIn, skipRead } from './paths.js'
import { splitTopLevel } from './toml.js'

const PATH_KEYWORDS = new Set(['crate', 'self', 'super'])
const NON_CRATE_LEADS = new Set([...PATH_KEYWORDS, 'std', 'core', 'alloc'])
const OTHER_SYSROOT_CRATES = new Set(['proc_macro', 'test'])
const ROOT_NAMES = new Set(['main.rs', 'lib.rs'])
// Bounds the O(depth²) growth of module-path strings on absurd input.
const MAX_MODULE_DEPTH = 1000

const isWordChar = (ch) => ch !== undefined && /\w/u.test(ch)

// Views aligned offset for offset with `content`. Block comments nest, and a `//` in a string is no comment.
export function lexRust(content) {
  const n = content.length
  const comments = []
  const blanked = []
  let i = 0
  while (i < n) {
    const start = i
    if (content.startsWith('//', i)) {
      const eol = content.indexOf('\n', i)
      i = eol === -1 ? n : eol
    } else if (content.startsWith('/*', i)) {
      let depth = 0
      do {
        const delta = content.startsWith('/*', i) ? 1 : (content.startsWith('*/', i) ? -1 : 0)
        depth += delta
        i += delta === 0 ? 1 : 2
      } while (i < n && depth > 0)
    } else {
      const lit = content[i] === "'" ? charLiteral(content, i) : stringLiteral(content, i)
      if (lit !== null) blanked.push([lit.start, lit.end])
      i = lit === null ? i + 1 : lit.next
      continue
    }
    comments.push([start, i])
    blanked.push([start, i])
  }
  return { code: blankRanges(content, comments), masked: blankRanges(content, blanked) }
}

function matchClose(text, open) {
  const close = { '[': ']', '(': ')', '{': '}' }[text[open]]
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++
    else if (text[i] === close && --depth === 0) return i
  }
  return text.length - 1
}

// `ranges` sorted by start; line breaks are kept.
function blankRanges(text, ranges) {
  let out = ''
  let at = 0
  for (const [start, end] of ranges) {
    const from = Math.max(start, at)
    if (end <= from) continue
    const gap = text.slice(from, end)
    const blank = gap.includes('\n') ? gap.replaceAll(/[^\n]+/gu, (run) => ' '.repeat(run.length)) : ' '.repeat(gap.length)
    out += text.slice(at, from) + blank
    at = end
  }
  return out + text.slice(at)
}

// A `b`/`c`/`r#…#` prefix must not be the tail of an identifier (`bar"`).
function stringLiteral(content, i) {
  let j = i
  if (content[i] !== '"') {
    if ((content[j] === 'b' || content[j] === 'c') && (content[j + 1] === '"' || content[j + 1] === 'r')) j++
    if ((content[j] !== 'r' && content[j] !== '"') || isWordChar(content[i - 1])) return null
  }
  let k = j + 1
  if (content[j] === '"') {
    while (k < content.length && content[k] !== '"') k += content[k] === '\\' ? 2 : 1
    return { start: j + 1, end: Math.min(k, content.length), next: k + 1 }
  }
  while (content[k] === '#') k++
  if (content[k] !== '"') return null
  const close = `"${'#'.repeat(k - j - 1)}`
  const found = content.indexOf(close, k + 1)
  const end = found === -1 ? content.length : found
  return { start: k + 1, end, next: end + close.length }
}

// Null for a lifetime or label (`'a`).
function charLiteral(content, i) {
  let end = i + 2
  if (content[i + 1] === '\\') {
    end = i + 3
    // `'\x41'`: two hex digits.
    if (content[i + 2] === 'x') end = i + 5
    else if (content[i + 2] === 'u' && content[i + 3] === '{') {
      const close = content.indexOf('}', i + 2)
      if (close === -1 || close - i - 2 > 10) return null
      end = close + 1
    }
  } else if (content[i + 1] === undefined || content[i + 1] === "'") return null
  else if (content[end] !== "'" && content.codePointAt(i + 1) > 0xff_ff) end = i + 3 // an astral char is two UTF-16 units
  return content[end] === "'" ? { start: i + 1, end, next: end + 1 } : null
}

const WORD_RE = /[A-Za-z_]\w*/uy
const WS_RE = /\s/u
// Items run to their `;` or body whatever commas they hold; not `union`, a weak keyword a field may be named.
const ITEM_KEYWORDS = new Set(['fn', 'impl', 'struct', 'enum', 'trait', 'type', 'const', 'static', 'mod', 'use', 'extern', 'macro_rules', 'unsafe', 'async', 'let'])
const INCLUDE_MACROS = new Set(['include', 'include_str', 'include_bytes'])
// Macros whose body is code for some other crate (a proc macro's output): nothing in it is this crate's.
const TEMPLATE_MACROS = new Set(['quote', 'quote_spanned', 'parse_quote', 'parse_quote_spanned'])
const STRING_LITERAL_RE = /^\s*(?:"((?:[^"\\]|\\[\s\S])*)"|r(#*)"([\s\S]*?)"\2)\s*$/u
const MANIFEST_DIR_CONCAT_RE = /^\s*concat!\s*\(\s*env!\s*\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*,/u
const INCLUDE_IN_ATTR_RE = /\b(include|include_str|include_bytes)!\s*(?=[([{])/gu
const DEFINING_KEYWORDS = new Set(['struct', 'enum', 'union', 'trait', 'type', 'fn', 'const', 'static'])
// Value-namespace items never lead a path: a `fn log` beside `use log::info` hides no crate.
const VALUE_KEYWORDS = new Set(['fn', 'const', 'static'])

// The concat's tail trimmed by hand: a lazy `([\s\S]*?),?\s*\)` re-scanned a whitespace run from each of its spaces.
function includeArg(text) {
  const manifest = MANIFEST_DIR_CONCAT_RE.exec(text)
  let arg = text
  if (manifest) {
    const rest = text.slice(manifest[0].length).trimEnd()
    if (!rest.endsWith(')')) return null
    arg = rest.slice(0, -1).trimEnd().replace(/,$/u, '')
  }
  const path = stringValue(arg)
  if (path === null) return null
  return manifest ? { path: path.replace(/^\/+/u, ''), base: 'manifest' } : { path, base: 'file' }
}

function stringValue(text) {
  const lit = STRING_LITERAL_RE.exec(text)
  if (!lit) return null
  return lit[1] === undefined ? lit[3] : unescapeString(lit[1])
}

// Null for a `\u{…}` past U+10FFFF or a surrogate, which rustc refuses.
function unescapeString(body) {
  let valid = true
  const text = body.replaceAll(/\\(?:u\{([0-9a-fA-F]{1,6})\}|x([0-9a-fA-F]{2})|\n\s*|(.))/gsu, (m, u, x, c) => {
    if (u !== undefined) {
      const cp = Number.parseInt(u, 16)
      if (cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF)) return String.fromCodePoint(cp)
      valid = false
      return ''
    }
    if (x !== undefined) return String.fromCharCode(Number.parseInt(x, 16))
    if (c === undefined) return ''
    return { n: '\n', r: '\r', t: '\t', 0: '\0' }[c] ?? c
  })
  return valid ? text : null
}
const EXTERN_CRATE_RE = /extern\s+crate\s+(?:r#)?(\w+)(?:\s+as\s+(?:r#)?(\w+))?\s*;/uy
const MACRO_EXPORT_RE = /^\s*macro_export\s*(?:\([\s\S]*\))?\s*$/u
// Run over the masked view, so string contents can't fake a path.
const LEAD_PATH_RE = /\b([a-z_]\w*)(?:::\w+)+/gu
const ATTR_PATH_RE = /^\s*path\s*=([\s\S]*)$/u
const attrPath = (text) => {
  const value = ATTR_PATH_RE.exec(text)?.[1]
  return value === undefined ? null : stringValue(value)
}
const CFG_ATTR_RE = /^\s*cfg\s*\(([\s\S]*)\)\s*$/u

const joinCfgs = (preds) => (preds.length === 0 ? null : (preds.length === 1 ? preds[0] : `all(${preds.join(', ')})`))

function parseAttr(text, masked) {
  const includes = []
  for (const m of masked.matchAll(INCLUDE_IN_ATTR_RE)) {
    const open = m.index + m[0].length
    const arg = includeArg(text.slice(open + 1, matchClose(masked, open)))
    if (arg !== null) includes.push({ kind: m[1], ...arg })
  }
  const attr = (fields) => ({ cfg: null, paths: [], pred: null, includes, ...fields })
  if (MACRO_EXPORT_RE.test(text)) return attr({ macroExport: true })
  if (/^\s*macro_use\s*$/u.test(text)) return attr({ macroUse: true })
  const path = attrPath(text)
  if (path !== null) return attr({ paths: [{ path, cfg: null }] })
  if (/^\s*test\s*$/u.test(text)) return attr({ cfg: 'test' })
  const cfg = CFG_ATTR_RE.exec(text)
  if (cfg) return attr({ cfg: normalizeCfg(cfg[1]) })
  const cfgAttr = /^\s*cfg_attr\s*\(([\s\S]*)\)\s*$/u.exec(text)
  if (!cfgAttr) return attr({})
  const parts = splitTopLevel(cfgAttr[1])
  const pred = normalizeCfg(parts.shift() ?? '')
  const paths = parts.map(attrPath).filter((value) => value !== null).map((value) => ({ path: value, cfg: pred }))
  const inner = parts.map((part) => CFG_ATTR_RE.exec(part)).filter(Boolean).map((m) => normalizeCfg(m[1]))
  const macroExport = parts.some((part) => MACRO_EXPORT_RE.test(part))
  return attr({ cfg: inner.length === 0 ? null : `any(not(${pred}), ${joinCfgs(inner)})`, paths, pred, macroExport })
}

const INERT_ATTR = { cfg: null, paths: [], pred: null, includes: [] }

// The loader never follows a path into another crate's tree, so `pub` and `pub(crate)` are one to it.
function parseVisibility(restriction) {
  const r = restriction.trim().replaceAll(/\s+/gu, ' ')
  if (r === 'crate' || r === 'self' || r === 'super') return r
  if (r.startsWith('in ')) return `in ${r.slice(3).replaceAll(' ', '')}`
  return 'crate'
}

export function parseUseTree(body) {
  const tokens = [...body.matchAll(/::|[{},*]|\bas\b|(?:r#)?\w+/gu)].map((m) => m[0])
  const out = []
  let pos = 0
  const peek = () => tokens[pos]
  const next = () => tokens[pos++]
  const isIdent = (tok) => tok !== undefined && tok !== 'as' && /^(?:r#)?\w+$/u.test(tok)
  const emit = (segments, absolute, binding, glob) => {
    const spec = `${absolute ? '::' : ''}${segments.join('::')}`
    if (segments.length > 0) out.push({ segments, absolute, spec, binding: binding === '_' ? null : binding, glob })
  }
  const parse = (prefix, absolute) => {
    let tok = peek()
    if (tok === '::' && prefix.length === 0) {
      next()
      absolute = true
      tok = peek()
    }
    if (tok === '{') {
      next()
      while (pos < tokens.length && peek() !== '}') {
        const before = pos
        parse(prefix, absolute)
        if (peek() === ',') next()
        if (pos === before) next() // malformed: make progress
      }
      next()
      return
    }
    if (tok === '*') {
      next()
      emit(prefix, absolute, null, true)
      return
    }
    if (!isIdent(tok)) return
    const segments = [...prefix]
    for (;;) {
      tok = next()
      if (!isIdent(tok)) return
      segments.push(tok.replace(/^r#/u, ''))
      if (peek() !== '::') break
      next()
      if (peek() === '{' || peek() === '*') {
        parse(segments, absolute)
        return
      }
    }
    let alias = null
    if (peek() === 'as') {
      next()
      alias = isIdent(peek()) ? next().replace(/^r#/u, '') : null
    }
    if (prefix.length > 0 && segments.length === prefix.length + 1 && segments.at(-1) === 'self') segments.pop()
    emit(segments, absolute, alias ?? segments.at(-1), false)
  }
  parse([], false)
  return out
}

export function scanRustItems(content, { features = null, maybeFeatures = null, test = false, target = null, units = null, templates = TEMPLATE_MACROS } = {}) {
  const env = units === null ? { features, maybeFeatures, test, target } : { units: units.map((u) => ({ ...u, test })) }
  const { code, masked } = lexRust(content)
  const n = masked.length
  const mods = []
  const imports = []
  const macros = []
  const calls = new Map()
  const callSites = new Map()
  const includes = []
  const defined = []
  const skipped = new Set()
  let unfollowed = 0
  const blanked = []
  const externCrates = []
  const bindings = new Set()
  const spans = []
  const stack = []
  const refs = new Map()
  const addRef = (spec, segments, absolute, ip, fromUse, macroCall) => {
    const key = `${ip.join('::')}\0${spec}\0${macroCall ? '!' : ''}`
    if (!refs.has(key)) refs.set(key, { spec, segments, absolute, inlinePath: ip, fromUse, macroCall })
  }
  const assocBlocks = []
  const foreignBlocks = []
  const openBlocks = (blocks, at) => {
    while (blocks.length > 0 && blocks.at(-1).end < at) blocks.pop()
    return blocks
  }
  // A `quote!` the file defines itself is no template.
  const localMacros = new Set([...masked.matchAll(/\bmacro_rules!\s*([A-Za-z_]\w*)/gu)].map((m) => m[1]))
  let depth = 0
  let pending = []
  let attrStart = 0
  let visNext = null
  const cfgScopes = []
  const openScope = (cfg) => cfgScopes.push({ depth, cfg, all: joinCfgs([...cfgScopes.map((s) => s.cfg), cfg]) })
  const verdict = memoized((pred) => evalCfg(pred, env))
  // A `#[cfg(…)] name! { … }` gates all its body declares (mio's `#[cfg(unix)] cfg_os_poll! { mod unix; }`).
  let macroBodyCfg = null
  // `cfg_if!`: `else if #[cfg(b)]` is gated on `all(not(a), b)`.
  const chains = new Map()
  const wordBefore = (pos) => {
    let k = skipWsBack(pos - 1)
    const end = k + 1
    while (k >= 0 && isWordChar(masked[k])) k--
    return k + 1 < end ? { word: masked.slice(k + 1, end), start: k + 1 } : null
  }
  const branchCfg = (at, own) => {
    const lead = wordBefore(at)
    if (lead === null || (lead.word !== 'if' && lead.word !== 'else')) return null
    const continuing = lead.word === 'else' || wordBefore(lead.start)?.word === 'else'
    const negations = continuing ? chains.get(depth + 1) ?? [] : []
    if (own === null && negations.length === 0) return null
    chains.set(depth + 1, own === null ? negations : [...negations, own])
    return joinCfgs([...negations.map((c) => `not(${c})`), ...(own === null ? [] : [own])])
  }
  const endBranch = (end, blockDepth) => {
    if (chains.has(blockDepth) && readWord(skipWs(end)) !== 'else') chains.delete(blockDepth)
  }
  // A `mod x;` in a macro body is an item only if the macro emits it, so it is tolerated when missing.
  let macroUntil = -1
  let macroName = null
  let templateMacro = null
  const defs = []
  const innermostEntry = (at) => openBlocks(defs, at).at(-1)
  const innermostDef = (at) => innermostEntry(at)?.macro ?? templateMacro
  const conditionalAt = (cfg, at) => (cfg !== null && verdict(cfg) !== true) || stack.some((s) => s.conditional) || at < macroUntil
  const inlinePath = () => stack.map((s) => s.name)
  const inlineDirs = () => stack.map((s) => s.dir)
  const closeTo = (targetDepth, at) => {
    while (stack.length > 0 && stack.at(-1).depth > targetDepth) {
      const top = stack.pop()
      spans.push({ start: top.start, end: at, path: [...inlinePath(), top.name], vis: top.vis })
    }
  }
  const isAssociated = (at, d) => openBlocks(assocBlocks, at).some((b) => b.start < at && b.depth === d)
  // A macro body counts (libc's `s! { … }`); a `fn` body doesn't.
  const atModuleLevel = (at) => {
    if (at < macroUntil) return true
    const base = stack.length > 0 ? stack.at(-1).depth : 0
    return depth === base || cfgScopes.some((s) => s.depth === depth) || openBlocks(foreignBlocks, at).some((b) => b.start < at && b.depth === depth)
  }
  const bodyOpen = (from) => {
    let nest = 0
    for (let k = from; k < n; k++) {
      const ch = masked[k]
      if (ch === '(' || ch === '[' || ch === '<') nest++
      else if (ch === ')' || ch === ']' || (ch === '>' && masked[k - 1] !== '-' && masked[k - 1] !== '=')) nest = Math.max(0, nest - 1)
      else if (nest === 0 && ch === '{') return k
      else if (nest === 0 && ch === ';') return -1
    }
    return -1
  }
  const readWord = (at) => {
    WORD_RE.lastIndex = at
    const m = WORD_RE.exec(masked)
    return m ? m[0] : null
  }
  const skipWs = (at) => {
    while (at < n && WS_RE.test(masked[at])) at++
    return at
  }
  const skipWsBack = (at) => {
    while (at >= 0 && WS_RE.test(masked[at])) at--
    return at
  }
  const skipItem = (from, itemLike, { elseChain, toSemicolon }) => {
    let nest = 0
    let angle = 0
    for (let k = from; k < n; k++) {
      const ch = masked[k]
      if (ch === '(' || ch === '[') nest++
      else if (ch === ')' || ch === ']') {
        if (--nest < 0) return k
      } else if (nest === 0) {
        if (ch === ';') return k + 1
        if (ch === '}') return k
        if (ch === '{') {
          const close = matchClose(masked, k)
          if (toSemicolon) {
            k = close
            continue
          }
          const after = skipWs(close + 1)
          if (!elseChain || readWord(after) !== 'else') return close + 1
          k = after + 3
          continue
        }
        if (ch === '<' && (angle > 0 || isWordChar(masked[k - 1]) || masked[k - 1] === ':')) angle++
        else if (ch === '>' && angle > 0 && masked[k - 1] !== '-' && masked[k - 1] !== '=') angle--
        else if (ch === ',' && angle === 0 && !itemLike) return k + 1
      }
    }
    return n
  }

  let i = 0
  while (i < n) {
    const ch = masked[i]
    if (WS_RE.test(ch)) {
      i++
      continue
    }
    if (i >= macroUntil) macroName = null
    if (ch === '#' && (masked[i + 1] === '[' || (masked[i + 1] === '!' && masked[i + 2] === '['))) {
      const outer = masked[i + 1] === '['
      const open = outer ? i + 1 : i + 2
      const close = matchClose(masked, open)
      const attr = parseAttr(code.slice(open + 1, close), masked.slice(open + 1, close))
      if (outer) {
        // A `cfg_attr` whose predicate never holds applies nothing: the paths in its text are dead code too.
        const inert = attr.pred !== null && verdict(attr.pred) === false
        if (inert) blanked.push([i, close + 1])
        if (pending.length === 0) attrStart = i
        pending.push(inert ? INERT_ATTR : attr)
      } else {
        // A `#![cfg]` that can't hold empties the enclosing module (outside a macro body): at the top, the file.
        if (attr.cfg !== null && verdict(attr.cfg) === false && i >= macroUntil) {
          if (depth === 0) return { ...scanRustItems(''), skipped }
          const top = stack.at(-1)
          if (top !== undefined && top.depth === depth) {
            const end = matchClose(masked, top.start - 1)
            blanked.push([i, end])
            pending = []
            i = end
            continue
          }
        }
        const conditional = conditionalAt(null, i)
        for (const inc of attr.includes) includes.push({ ...inc, conditional })
        pending = []
      }
      i = close + 1
      continue
    }
    // A `pub` hands its attributes on to the keyword after it.
    const word = readWord(i)
    const attrs = pending
    pending = []
    const attrCfg = word === 'pub' ? null : joinCfgs(attrs.map((a) => a.cfg).filter((c) => c !== null))
    const own = ch === '{' ? branchCfg(attrs.length > 0 ? attrStart : i, attrCfg) ?? attrCfg : attrCfg
    const cfg = own === null ? cfgScopes.at(-1)?.all ?? null : joinCfgs([...cfgScopes.map((s) => s.cfg), own])
    if (cfg !== null && verdict(cfg) === false) {
      visNext = null
      const end = skipItem(word === null ? i : i + word.length, word !== null && ITEM_KEYWORDS.has(word), { elseChain: ch !== '{', toSemicolon: word === 'let' })
      blanked.push([attrStart, end])
      if (ch === '{') endBranch(end, depth + 1)
      i = end
      continue
    }
    if (word !== 'pub' && attrs.length > 0) {
      const conditional = conditionalAt(cfg, i)
      for (const a of attrs) for (const inc of a.includes) includes.push({ ...inc, conditional })
    }
    if (word === null) {
      if (ch === '{') {
        depth++
        const gate = own ?? macroBodyCfg
        macroBodyCfg = null
        if (gate !== null) openScope(gate)
      } else if (ch === '}') {
        depth--
        closeTo(depth, i)
        while (cfgScopes.at(-1)?.depth > depth) cfgScopes.pop()
        endBranch(i + 1, depth + 1)
      } else visNext = null
      i++
      continue
    }
    const vis = visNext
    visNext = null
    const within = macroName
    const templating = within === 'macro_rules'
    const bang = skipWs(i + word.length)
    if (masked[bang] === '!') {
      let open = skipWs(bang + 1)
      let definition = null
      if (word === 'macro_rules') {
        const name = readWord(open)
        if (name !== null) {
          open = skipWs(open + name.length)
          const gate = GATE_MACRO_RE.test(name) && masked[open] === '{' ? gatePredicate(code, masked, open, matchClose(masked, open)) : undefined
          definition = { name, exported: attrs.some((a) => a.macroExport === true), includes: [], calls: new Set(), pathCalls: new Set(), offset: i, at: i, template: templating ? templateMacro.name : null, gate, cfg, macro: within }
          macros.push(definition)
          if (i >= macroUntil) templateMacro = definition
        }
      }
      if (masked[open] === '{' || masked[open] === '(' || masked[open] === '[') {
        const close = matchClose(masked, open)
        // A `macro_rules!` with no name defines nothing (rustc refuses it); a template's body is another crate's code.
        const unnamed = word === 'macro_rules' && definition === null
        if (unnamed || (templates.has(word) && !localMacros.has(word))) {
          if (!unnamed) skipped.add(word)
          blanked.push([i, close + 1])
          i = close + 1
          continue
        }
        if (definition !== null) {
          openBlocks(defs, i)
          defs.push({ macro: definition, end: close, depth: stack.length })
        }
        if (i >= macroUntil) macroName = word
        // A cfg on a `macro_rules!` gates the definition, not what its template declares where invoked.
        if (word !== 'macro_rules') {
          if (own !== null && masked[open] === '{') macroBodyCfg = own
          // A call in a template is the definition's, made where that is invoked.
          const def = templating ? innermostDef(i) : null
          const pathQualified = masked[i - 1] === ':' && masked[i - 2] === ':'
          if (def !== null) (pathQualified ? def.pathCalls : def.calls).add(word)
          else {
            if (!pathQualified) upsert(calls, word, () => []).push(i)
            upsert(callSites, word, () => []).push({ offset: i, inlinePath: inlinePath(), inlineDirs: inlineDirs() })
          }
          if (INCLUDE_MACROS.has(word)) {
            const text = code.slice(open + 1, close)
            const arg = includeArg(text)
            // Build output (`OUT_DIR`) is nobody's to follow.
            if (arg === null) unfollowed += /\bOUT_DIR\b/u.test(text) ? 0 : 1
            else if (def !== null) def.includes.push({ kind: word, ...arg })
            else includes.push({ kind: word, ...arg, conditional: conditionalAt(cfg, i) })
          }
        }
        macroUntil = Math.max(macroUntil, close)
      }
    }
    if (word === 'impl' || word === 'trait') {
      const open = bodyOpen(i + word.length)
      if (open !== -1) assocBlocks.push({ start: open, end: matchClose(masked, open), depth: depth + 1 })
    } else if (word === 'extern' && readWord(bang) !== 'crate') {
      let k = bang
      if (masked[k] === '"') k = skipWs(masked.indexOf('"', k + 1) + 1)
      if (masked[k] === '{') foreignBlocks.push({ start: k, end: matchClose(masked, k), depth: depth + 1 })
    }
    // Not a `*const T` pointer type; `const fn`, `static mut` and `static ref` define no `fn`, `mut` or `ref`.
    if (DEFINING_KEYWORDS.has(word) && atModuleLevel(i) && !isAssociated(i, depth) && !templating && !(word === 'const' && masked[skipWsBack(i - 1)] === '*')) {
      let at = skipWs(i + word.length)
      if (masked.startsWith('mut ', at) || masked.startsWith('ref ', at)) at = skipWs(at + 3)
      if (masked.startsWith('r#', at)) at += 2
      const name = readWord(at)
      const next = name === null ? null : masked[skipWs(at + name.length)]
      if (name !== null && !ITEM_KEYWORDS.has(name) && (word !== 'union' || next === '{' || next === '<')) defined.push({ name, inlinePath: inlinePath(), vis, cfg, macro: within, ns: VALUE_KEYWORDS.has(word) ? 'value' : 'type' })
    }
    if (word === 'pub') {
      pending = attrs
      i = skipWs(i + 3)
      visNext = 'crate'
      if (masked[i] === '(') {
        const close = matchClose(masked, i)
        visNext = parseVisibility(masked.slice(i + 1, close))
        i = close + 1
      }
      continue
    }
    if (word === 'mod') {
      let j = skipWs(i + 3)
      if (masked.startsWith('r#', j)) j += 2
      const name = readWord(j)
      if (name === null) {
        i = j
        continue
      }
      const k = skipWs(j + name.length)
      const conditional = conditionalAt(cfg, i)
      // rustc applies the first `#[path]` whose predicate holds; then the default lookup is off.
      const live = attrs.flatMap((a) => a.paths).filter((p) => p.cfg === null || verdict(p.cfg) !== false)
      const applies = live.findIndex((p) => p.cfg === null || verdict(p.cfg) === true)
      if (masked[k] === ';') {
        const paths = applies === -1 ? live : (applies === 0 ? [{ path: live[0].path, cfg: null }] : live.slice(0, applies + 1))
        mods.push({
          name, inlinePath: inlinePath(), inlineDirs: inlineDirs(), cfg, conditional, paths, noDefault: applies !== -1, vis,
          macroUse: attrs.some((a) => a.macroUse === true), macro: within, offset: i, at: i,
          template: templating ? innermostDef(i).name : null, templateDepth: templating ? innermostEntry(i)?.depth ?? 0 : 0,
        })
        i = k + 1
        continue
      }
      if (masked[k] === '{') {
        // `#[path = "dir"] mod m { mod a; }` finds `a` under `dir/`, not `m/`.
        const dir = live[applies]?.path ?? name
        depth++
        if (own !== null) openScope(own)
        stack.push({ name, dir, depth, conditional, start: k + 1, vis })
        i = k + 1
        continue
      }
      i = k
      continue
    }
    if (word === 'use') {
      const end = masked.indexOf(';', i + 3)
      const stop = end === -1 ? n : end
      const body = code.slice(i + 3, stop)
      // Macro input (`Token![use]`) or a metavariable (`use $m::X;`, quote's `#path`; not `r#`): can't be placed.
      if (!/^\s*[A-Za-z_{:$]/u.test(body) || /(?<!\br)#|\$(?!crate\b)/u.test(body)) {
        i += 3
        continue
      }
      const ip = inlinePath()
      // `use $crate::…` in a template imports into whichever module invokes the macro.
      const template = templating && /\$crate\b/u.test(body)
      for (const p of parseUseTree(body)) {
        addRef(p.spec, p.segments, p.absolute, ip, true, false)
        const im = { segments: p.segments, absolute: p.absolute, binding: p.binding, glob: p.glob, inlinePath: ip, vis, cfg, macro: within, template }
        imports.push(im)
        if (hidesCrate(im)) bindings.add(p.binding)
      }
      blanked.push([i, stop])
      i = stop + 1
      continue
    }
    if (word === 'extern') {
      EXTERN_CRATE_RE.lastIndex = i
      const m = EXTERN_CRATE_RE.exec(masked)
      if (m) {
        const ip = inlinePath()
        externCrates.push({ name: m[1], alias: m[2] ?? null, inlinePath: ip, macroUse: attrs.some((a) => a.macroUse === true) })
        if (m[2] !== undefined) bindings.add(m[2])
        const selfCrate = m[1] === 'self'
        imports.push({ segments: [selfCrate ? 'crate' : m[1]], absolute: !selfCrate, binding: m[2] ?? m[1], glob: false, inlinePath: ip, vis, cfg, macro: within })
        i = EXTERN_CRATE_RE.lastIndex
        continue
      }
    }
    i += word.length
  }
  closeTo(0, n)
  // What a template declares stands where the macro is first invoked here (serde's `crate_root! { … mod de; … }`).
  for (const m of [...mods, ...macros]) if (m.template !== null) m.offset = calls.get(m.template)?.[0] ?? Infinity

  const inlineAt = (offset) => {
    let best = []
    for (const s of spans) if (s.start <= offset && offset < s.end && s.path.length > best.length) best = s.path
    return best
  }
  // Not in dead code: a test's `quickcheck::quickcheck(…)` mustn't pull the dev-dependency in.
  const exprs = blankRanges(masked, blanked.toSorted((a, b) => a[0] - b[0]))
  // A metavariable lead (`$trait::fmt(…)`) names nothing; `$crate::…` names this crate.
  const paths = [...exprs.matchAll(LEAD_PATH_RE)].filter((m) => exprs[m.index - 1] !== '$' || m[1] === 'crate')
  const keywordPaths = paths.filter((m) => PATH_KEYWORDS.has(m[1]))
  const leadPaths = paths.filter((m) => !NON_CRATE_LEADS.has(m[1]))
  for (const m of [...keywordPaths, ...leadPaths]) {
    let after = m.index + m[0].length
    while (after < n && WS_RE.test(exprs[after])) after++
    const macroCall = exprs[after] === '!' && exprs[after + 1] !== '='
    addRef(m[0], m[0].split('::'), false, inlineAt(m.index), false, macroCall)
  }
  const inlineModuleVis = new Map()
  for (const s of spans) upsert(inlineModuleVis, s.path.join('::'), () => s.vis)
  const inlineModules = [...inlineModuleVis.keys()].map((p) => p.split('::'))
  return { mods, refs: [...refs.values()], externCrates, bindings, imports, macros, calls, callSites, includes, unfollowed, defined, inlineModules, inlineModuleVis, skipped }
}

const hidesCrate = (im) => im.binding !== null && (im.segments.length > 1 || im.binding !== im.segments[0])

export function getModuleDir(filePath, { root = false } = {}) {
  const lastSlash = filePath.lastIndexOf('/')
  const dir = lastSlash === -1 ? '' : filePath.slice(0, lastSlash)
  const name = filePath.slice(lastSlash + 1)
  if (root || ROOT_NAMES.has(name) || name === 'mod.rs') return dir
  const stem = name.replace(/\.rs$/u, '')
  return dir ? `${dir}/${stem}` : stem
}

const ownsDir = (file, { roots, pathLoaded }) => roots?.has(file) === true || pathLoaded?.has(file) === true

// A file owning its directory tries the `<stem>/` rule after, so a glob-listed module file still resolves.
export function resolveModPath(modName, fromFile, { knownSources, baseDir, host, roots, pathLoaded, inlinePath = [], boundary = '.' } = {}) {
  const owns = ownsDir(fromFile, { roots, pathLoaded })
  for (const dir of new Set([getModuleDir(fromFile, { root: owns }), getModuleDir(fromFile)])) {
    // An inline module's `#[path = "…"]` may climb (`..`): held to `boundary` like any explicit path.
    const base = normalizeRel(dir, [...inlinePath, modName].filter(Boolean).join('/'))
    if (base === null || !withinDir(base, boundary)) continue
    const found = [`${base}.rs`, `${base}/mod.rs`].find((c) => isFileIn(c, knownSources, baseDir, host))
    if (found) return found
  }
  return null
}

// Inside inline modules, relative to the file's module dir plus theirs.
export function resolveExplicitModPath(explicitPath, fromFile, { knownSources, baseDir, host, roots, pathLoaded, inlinePath = [], boundary = '.' } = {}) {
  const dir = inlinePath.length === 0
    ? posix.dirname(fromFile)
    : [getModuleDir(fromFile, { root: ownsDir(fromFile, { roots, pathLoaded }) }), ...inlinePath].filter(Boolean).join('/')
  const rel = normalizeRel(dir, explicitPath)
  if (rel === null || !withinDir(rel, boundary)) return null
  return isFileIn(rel, knownSources, baseDir, host) ? rel : null
}

const withinDir = (rel, dir) => dir === '.' || rel === dir || rel.startsWith(`${dir}/`)

// A vendored crate's file linked out of its package (to the project's `.env`, say) is refused.
export function withinRealDir(baseDir, rel, within, { who = 'loader.rust', realDirs = new Map(), host = diskHost } = {}) {
  if (within === '.') return true
  const back = toPosix(relative(upsert(realDirs, within, () => host.realpath(join(baseDir, within))), host.realpath(join(baseDir, rel))))
  if (!relativeEscapes(back)) return true
  console.warn(`[${who}] Refusing file outside its package: ${rel} (a link out of ${within})`)
  return false
}

// A published crate never names a file outside its package; the project's own code may reach the bundle root.
export function boundaryOf(file, ctx) {
  return ctx?.isVendored(file) === true ? ctx.packageInfo(file).dir : '.'
}

function includeTarget(inc, file, ctx) {
  const dir = inc.base === 'manifest' ? ctx?.packageInfo(file)?.dir ?? null : posix.dirname(file)
  if (dir === null) return null
  const rel = normalizeRel(dir, inc.path)
  if (rel === null || !withinDir(rel, boundaryOf(file, ctx))) {
    console.warn(`[loader.rust] Refusing include outside its package: ${inc.path} from ${file}`)
    return null
  }
  return rel
}

export function resolveModDecl(decl, fromFile, opts = {}) {
  const o = { ...opts, inlinePath: decl.inlineDirs ?? decl.inlinePath }
  const out = []
  for (const { path, cfg } of decl.paths) {
    const file = resolveExplicitModPath(path, fromFile, o)
    if (file && !out.some((x) => x.file === file)) out.push({ cfg, file, explicit: true })
    if (cfg === null) return out
  }
  // A variant that always applies leaves no build for the default lookup.
  const fallback = decl.noDefault === true ? null : resolveModPath(decl.name, fromFile, o)
  if (fallback && !out.some((x) => x.file === fallback)) out.push({ cfg: null, file: fallback, explicit: false })
  return out
}

// `use` names underscore but the vendor dir may hyphenate, so try both.
export function resolveVendoredCrate(crateName, { knownSources } = {}) {
  const norm = normName(crateName)
  return [norm, norm.replaceAll('_', '-')].map((dir) => `${VENDOR_DIR}/${dir}/src/lib.rs`).find((lib) => knownSources?.has(lib)) ?? null
}

// Roots by name or manifest come first, so their trees claim files before a glob-listed module file claims itself.
export function crateRoots(sources, explicit = [], cargo = null) {
  const knownRoot = (path) => ROOT_NAMES.has(path.slice(path.lastIndexOf('/') + 1)) || cargo?.isLibRoot(path) === true
  return new Set([...[...sources.keys()].filter(knownRoot), ...explicit.filter((r) => sources.has(r))])
}

export function buildModuleTrees(sources, resolutions, roots, inlineModules = null, mountCfgs = null, gatesOf = null) {
  const trees = new Map()
  const files = new Map()
  const mountLeaves = (decls, path) => (decls === undefined ? [] : anyOf(decls.map(({ cfg, macro, via }) => [...cfgLeaves(cfg), ...gateLeaves(macro, gatesOf?.(path)), ...mountLeaves(via, path)])))
  for (const root of roots) {
    if (!sources.has(root)) continue
    const tree = new Map([['crate', root]])
    trees.set(root, tree)
    const seen = new Set()
    const queue = [[root, 'crate', 0, [], null]]
    for (let qi = 0; qi < queue.length; qi++) {
      const [path, modulePath, depth, leaves, parent] = queue[qi]
      upsert(files, path, () => ({ root, modulePath, leaves, parent, roots: new Set() })).roots.add(root)
      if (seen.has(path) || depth >= MAX_MODULE_DEPTH) continue
      seen.add(path)
      const mount = (spec, sub, target) => {
        const variants = target instanceof Map ? [...target] : [['*', target]]
        for (const [key, file] of variants) {
          if (!tree.has(sub)) tree.set(sub, file)
          const variant = variants.length > 1 ? [{ key: 'variant', site: sub, value: key.replace(/#\d+$/u, ''), neg: false }] : []
          queue.push([file, sub, depth + 1, [...leaves, ...mountLeaves(mountCfgs?.get(path)?.get(spec)?.get(file), path), ...variant], path])
        }
      }
      const claimInline = (segments) => {
        for (let k = 1; k <= segments.length; k++) {
          const key = `${modulePath}::${segments.slice(0, k).join('::')}`
          if (!tree.has(key)) tree.set(key, path)
        }
      }
      // Module files first, so a `mod imp;` file beats a `mod imp { … }` of the same name in any order.
      const specs = resolutions.get(path) ?? []
      for (const [spec, target] of specs) {
        if (spec.startsWith('mod ') && !spec.includes('::')) mount(spec, `${modulePath}::${spec.slice(4)}`, target)
      }
      for (const [spec, target] of specs) {
        // An `include!`d file's tokens are this module's.
        if (spec.startsWith('include ')) queue.push([target, modulePath, depth + 1, leaves, path])
        else if (spec.startsWith('mod ') && spec.includes('::')) {
          claimInline(spec.slice(4).split('::').slice(0, -1))
          mount(spec, `${modulePath}::${spec.slice(4)}`, target)
        }
      }
      for (const inline of inlineModules?.get(path) ?? []) claimInline(inline)
    }
  }
  return { trees, files }
}

// Unless the path is absolute, a name the file imported is no crate: `use std::io; io::stdin()`.
const crateLead = ({ segments, absolute }, bindings) => {
  const head = segments[0]
  return NON_CRATE_LEADS.has(head) || (!absolute && bindings.has(head)) ? null : head
}

// A `pub(in …)` naming no ancestor (rustc rejects it) reads as `crate`.
function visibilityScope(vis, modulePath) {
  if (vis === null) return modulePath
  const parent = modulePath.includes('::') ? modulePath.slice(0, modulePath.lastIndexOf('::')) : 'crate'
  const named = new Map([['crate', 'crate'], ['self', modulePath], ['super', parent]])
  if (named.has(vis)) return named.get(vis)
  const segments = vis.slice(3).split('::')
  if (!named.has(segments[0])) return 'crate'
  const cur = named.get(segments[0]).split('::')
  let i = 1
  for (; segments[i] === 'super' && cur.length > 1; i++) cur.pop()
  const scope = [...cur, ...segments.slice(i)].join('::')
  return modulePath === scope || modulePath.startsWith(`${scope}::`) ? scope : 'crate'
}

function cfgLeaves(pred) {
  if (pred == null) return []
  const p = pred.trim()
  const m = /^(all|any|not)\s*\(([\s\S]*)\)$/u.exec(p)
  if (!m) {
    if (p === 'true') return [] // `false` is a leaf the build rules out (leafFalse)
    const kv = /^((?:r#)?[\w-]+)\s*(?:=\s*"([^"]*)")?$/u.exec(p)
    return kv ? [{ key: cfgName(kv[1]), value: kv[2] ?? null, neg: false }] : []
  }
  const parts = splitTopLevel(m[2]).filter((part) => part.trim() !== '').map(cfgLeaves)
  if (m[1] === 'all') return parts.flat()
  if (m[1] === 'any') return anyOf(parts)
  return parts.length === 1 ? negated(parts[0]) : []
}
const MAX_ALTERNATIVES = 16
const anyOf = (alts) => {
  const uniq = new Map()
  for (const alt of alts) {
    if (alt.length === 0) return []
    uniq.set(alt.map(leafKey).toSorted().join('&'), alt)
  }
  const keys = [...uniq.values()].map((alt) => new Set(alt.map(leafKey)))
  const list = [...uniq.values()].filter((_, i) => !keys.some((other) => other.size < keys[i].size && other.isSubsetOf(keys[i])))
  if (list.length <= 1) return list[0] ?? []
  if (list.length > MAX_ALTERNATIVES || list.some((alt) => alt.some((l) => l.many !== undefined))) return [{ key: UNDECIDED_KEY, value: null, neg: false, many: list }]
  return [{ key: 'any', value: null, neg: false, alts: list }]
}
// An `any` the loader doesn't follow: never decided, held, custom nor exclusive, so never a certain answer.
const UNDECIDED_KEY = 'any(…)!'
const negated = (leaves) => {
  if (leaves.length !== 1) return anyOf(leaves.map((l) => negated([l])))
  const [l] = leaves
  return l.alts === undefined ? [{ ...l, neg: !l.neg }] : l.alts.flatMap(negated)
}

// A gate macro (tokio's `cfg_io_uring!`) wraps each item of its body in the cfg its definition writes.
const GATE_MACRO_RE = /^cfg_(?!if$)\w+$/u
function gatePredicate(code, masked, open, close) {
  let seen = null
  for (let i = masked.indexOf('=>', open); i !== -1 && i < close; i = masked.indexOf('=>', i + 2)) {
    let start = i + 2
    while (WS_RE.test(masked[start] ?? '')) start++
    if (!'{(['.includes(masked[start] ?? ' ')) continue
    const end = matchClose(masked, start)
    const preds = []
    for (const m of masked.slice(start, end).matchAll(/#\s*\[\s*cfg\s*\(/gu)) {
      const paren = start + m.index + m[0].length - 1
      preds.push(normalizeCfg(code.slice(paren + 1, matchClose(masked, paren))))
    }
    if (preds.length === 0) return null
    const pred = joinCfgs([...new Set(preds)].toSorted())
    if (seen !== null && seen !== pred) return null
    seen = pred
    i = end
  }
  return seen
}
// An unreadable definition gives a never-certain leaf of the macro's name: `cfg_not_x!` isn't `not(cfg_x!)`.
function gateLeaves(macro, gates = null) {
  if (macro == null || !GATE_MACRO_RE.test(macro)) return []
  const pred = gates?.get(macro)
  return typeof pred === 'string' ? cfgLeaves(pred) : [{ key: `${macro}!`, value: null, neg: false }]
}

const SINGLE_VALUED_CFG_KEYS = new Set(['target_os', 'target_arch', 'target_env', 'target_vendor', 'target_abi', 'target_pointer_width', 'target_endian', 'panic'])
const NON_UNIX_OS = new Set(['windows', 'none', 'uefi', 'wasi', 'solana', 'cuda', 'xous', 'zkvm', 'psp', 'unknown'])
const isWindowsLeaf = (l) => (l.key === 'windows' && l.value === null) || ((l.key === 'target_os' || l.key === 'target_family') && l.value === 'windows')
const isUnixLeaf = (l) => (l.key === 'unix' && l.value === null) || (l.key === 'target_family' && l.value === 'unix')

function cfgExclusive(a, b) {
  const [pa, pb] = [prepared(a), prepared(b)]
  for (const k of pa.negKeys) if (pb.keys.has(k)) return true
  for (const [k, v] of pa.values) if (pb.values.has(k) && pb.values.get(k) !== v) return true
  if ((pa.windows && (pb.unix || pb.otherOs)) || (pb.windows && (pa.unix || pa.otherOs)) || (pa.unix && pb.nonUnixOs) || (pb.unix && pa.nonUnixOs)) return true
  for (const x of pa.anys) if (x.alts.every((alt) => cfgExclusive(alt, b))) return true
  for (const y of pb.anys) if (y.alts.every((alt) => cfgExclusive(a, alt))) return true
  return false
}
// Cached on the leaf list; a key with several values (`MANY`) holds with nothing.
const MANY = Symbol('many')
function prepared(leaves) {
  if (leaves.prep !== undefined) return leaves.prep
  const prep = { keys: new Set(), negKeys: [], values: new Map(), anys: [], windows: false, unix: false, otherOs: false, nonUnixOs: false }
  for (const l of leaves) {
    if (l.alts !== undefined) {
      prep.anys.push(l)
      continue
    }
    if (l.many !== undefined) continue
    const k = leafKey(l)
    prep.keys.add(k)
    prep.negKeys.push(l.neg ? k.slice(1) : `!${k}`)
    if (l.neg) continue
    if (l.value !== null && (SINGLE_VALUED_CFG_KEYS.has(l.key) || l.key === 'variant')) {
      const site = l.key === 'variant' ? `variant@${l.site}` : l.key
      prep.values.set(site, prep.values.has(site) && prep.values.get(site) !== l.value ? MANY : l.value)
    }
    if (isWindowsLeaf(l)) prep.windows = true
    if (isUnixLeaf(l)) prep.unix = true
    if (l.key === 'target_os' && l.value !== null && l.value !== 'windows') prep.otherOs = true
    if (l.key === 'target_os' && NON_UNIX_OS.has(l.value)) prep.nonUnixOs = true
  }
  leaves.prep = prep
  return prep
}

const leafKeys = new WeakMap()
const leafKey = (l) => upsert(leafKeys, l, () => (l.alts === undefined ? `${l.neg ? '!' : ''}${l.key}${l.site === undefined ? '' : `@${l.site}`}${l.value === null ? '' : `=${l.value}`}` : `any(${l.alts.map((alt) => alt.map(leafKey).toSorted().join('&')).toSorted().join(',')})`))

const NO_LEAVES = { leaves: [], key: '' }
function leafSet(leaves, sets) {
  if (leaves.length === 0) return NO_LEAVES
  const uniq = new Map(leaves.map((l) => [leafKey(l), l]))
  const key = [...uniq.keys()].toSorted().join('|')
  return upsert(sets, key, () => ({ leaves: [...uniq.values()], key }))
}
const unionLeaves = (a, b, sets) => {
  if (a.key === '') return b
  if (b.key === '' || b.key === a.key) return a
  return upsert((a.unions ??= new Map()), b.key, () => leafSet([...a.leaves, ...b.leaves], sets))
}
const eitherLeaves = (a, b, sets) => {
  if (a.key === b.key) return a
  if (a.key === '' || b.key === '') return NO_LEAVES
  const altsOf = (s) => (s.leaves.length === 1 && s.leaves[0].alts !== undefined ? s.leaves[0].alts : [s.leaves])
  return leafSet(anyOf([...altsOf(a), ...altsOf(b)]), sets)
}

const compatible = (asker, set) => asker === undefined || set.key === '' || asker.contradictory || upsert(asker.compat, set.key, () => !cfgExclusive(asker.set.leaves, set.leaves))
// What the asker's build can't compile is taken last; an asker whose own can't hold (`deadHere`) gets no verdict.
const leafFalse = (l, build) => {
  if (l.alts !== undefined) return l.alts.every((alt) => alt.some((m) => leafFalse(m, build)))
  if (l.key === 'false' && l.value === null) return !l.neg
  const verdict = evalCfgKey(l.key, l.value, build)
  return l.neg ? verdict === true : verdict === false
}
const deadUnder = (leaves, build) => build !== undefined && leaves.some((l) => leafFalse(l, build))
const deadFor = (asker, set) => asker !== undefined && !asker.deadHere && set.key !== '' && upsert(asker.dead, set.key, () => deadUnder(set.leaves, asker.build))
// A custom cfg's negation (`not(loom)`) is presumed to hold.
const holds = (l, keys, custom) => l.many === undefined && (keys.has(leafKey(l)) || (l.alts === undefined ? l.neg && custom(l.key) : l.alts.some((alt) => alt.every((m) => holds(m, keys, custom)))))
const entailed = (asker, set) => asker === undefined || set.key === '' || (!asker.contradictory && upsert(asker.sure, set.key, () => set.leaves.every((l) => holds(l, asker.keys, asker.custom))))
// Any other positive leaf is a custom `--cfg` (`loom`, `docsrs`), off unless the package may set it (cfgsSetFor).
const KNOWN_CFG_KEYS = new Set([...TARGET_CFG_KEYS, 'false', 'feature', 'test', 'doctest', 'doc', 'debug_assertions', 'overflow_checks', 'panic', 'proc_macro', 'miri', 'sanitize', 'target_feature', 'target_thread_local', 'ub_checks', 'relocation_model', 'fmt_debug', 'clippy', 'rustfmt', 'variant'])
const customKey = (key) => !KNOWN_CFG_KEYS.has(key) && !key.endsWith('!')
const doubtfulLeaf = (l, askerLeaves, custom) => (l.alts === undefined ? !l.neg && custom(l.key) : l.alts.every((alt) => cfgExclusive(alt, askerLeaves) || alt.some((m) => doubtfulLeaf(m, askerLeaves, custom))))
const hasCustom = (leaves, custom) => leaves.some((l) => (l.alts === undefined ? !l.neg && custom(l.key) : l.alts.some((alt) => hasCustom(alt, custom))))
const doubtful = (asker, set) => {
  if (asker === undefined || set.key === '') return false
  set.custom ??= hasCustom(set.leaves, customKey)
  return set.custom && upsert(asker.doubt, set.key, () => set.leaves.some((l) => !holds(l, asker.keys, asker.custom) && doubtfulLeaf(l, asker.set.leaves, asker.custom)))
}

function stabilizeClosures(ctx) {
  const cyclic = [...ctx.closures.values()].flatMap((memo) => [...memo.values()].filter((entry) => entry.cyclic === true))
  if (cyclic.length === 0) return false
  const reset = () => {
    ctx.provided.clear()
    ctx.opaque.clear()
    ctx.opaqueGlobs.clear()
    for (const im of [...ctx.imports.values()].flatMap((byModule) => [...byModule.values()].flatMap(importsIn))) {
      delete im.source
      delete im.answers
    }
  }
  let changed = false
  for (let round = 0; round < MAX_STABILIZE_ROUNDS; round++) {
    reset()
    let grew = false
    for (const entry of cyclic) {
      const again = entry.compute()
      if (again.length !== entry.value.length) {
        entry.value = again
        grew = true
      }
    }
    if (!grew) break
    changed = true
  }
  reset()
  return changed
}
const MAX_STABILIZE_ROUNDS = 8

const importsIn = (of) => [...of.globs, ...[...of.named.values()].flat()]

const minHit = (ctx) => Math.min(...ctx.hits)

function commonDepth(a, b) {
  const [x, y] = [a.split('::'), b.split('::')]
  let depth = 0
  while (depth < x.length && depth < y.length && x[depth] === y[depth]) depth++
  return depth
}

// `brief`: the first answer will do, without what else the name may be.
function pick(candidates, root, ctx, asker, ns = null, brief = false) {
  const maybes = []
  let doubted = null
  let lastResort = null
  let valueOnly = false
  let ownValue = false
  const answerOf = (c, briefly) => {
    if (c.import === undefined) return { ...c.answer, through: c.through }
    const im = c.import
    // Met again while being followed (`use log;` asks its own module for `log`).
    if (im.following !== undefined) {
      ctx.hits.add(im.following)
      return null
    }
    const r = follow(im, root, ctx, asker, ns, briefly)
    if (r === VALUE_ONLY) valueOnly = true
    if (bindsNothing(im, r, ns, ctx)) return null
    // One leading out of the bundle binds the name as an item of its file; `use serde;` is the lead's to report.
    return { ...(r ?? { kind: 'item', file: im.file }), through: c.through }
  }
  // When settling a cycle, those less than sure wait: one that is sure makes them moot, unfollowed.
  const waiting = { maybe: [], doubt: [], dead: [] }
  for (const c of candidates) {
    if (!compatible(asker, c.leaves)) continue
    if (ns === 'type' && c.ns === 'value') {
      valueOnly = true
      ownValue = true
      continue
    }
    if (ns === 'macro' ? (c.ns !== undefined && c.ns !== 'macro') || c.answer?.kind === 'module' : c.ns === 'macro') continue
    const dead = deadFor(asker, c.leaves)
    const doubt = !dead && doubtful(asker, c.leaves)
    const sure = !dead && !doubt && entailed(asker, c.leaves)
    if (ctx.settling && !sure) {
      waiting[dead ? 'dead' : (doubt ? 'doubt' : 'maybe')].push(c)
      continue
    }
    if ((doubt || dead) && (maybes.length > 0 || doubted !== null)) continue
    if (dead && lastResort !== null) continue
    const answer = answerOf(c, brief)
    if (answer === null) continue
    if (sure) return answer
    if (dead) lastResort = answer
    else if (doubt) doubted = answer
    else maybes.push({ answer, leaves: c.leaves })
  }
  for (const c of waiting.maybe) {
    const answer = answerOf(c, true)
    if (answer === null) continue
    if (brief) return answer
    maybes.push({ answer, leaves: c.leaves, inFull: () => answerOf(c, false) })
  }
  if (maybes.length > 0) return withAlternatives(maybes, asker)
  for (const c of [...waiting.doubt, ...waiting.dead]) {
    const answer = answerOf(c, brief)
    if (answer !== null) return answer
  }
  if (doubted !== null) return doubted
  if (lastResort !== null) return lastResort
  // Known through imports alone, which count for nothing while they are being followed.
  if (valueOnly && !ownValue) ctx.unsettled++
  return valueOnly ? VALUE_ONLY : null
}

// `pub use util::helper;` of a `fn helper` binds no macro.
const bindsNothing = (im, r, ns, ctx) => r === VALUE_ONLY || (r === null ? im.segments.length === 1 : ns === 'macro' && (r.kind !== 'item' || !definesMacro(ctx, r.file, r.macroName)))

// An answer that rests on an import still being followed isn't kept, so the imports of a cycle are walked again from one
// another, along every path through it: exponentially many. Past REWALKS of those in a tree, each is walked once until
// the import that led into the cycle is done, to keep what they reach outside of it. That one is then followed anew to
// settle its answer, at no more cost than it takes: in brief where only the first answer counts, never twice to nowhere.
const REWALKS = 5000
function follow(im, root, ctx, asker, ns, brief) {
  const key = `${asker?.set.key ?? ''}\0${ns}`
  const kept = im.answers?.get(key)
  if (kept !== undefined) return kept
  if (ctx.settling) {
    const nowhere = ctx.nowhere.get(im)?.get(key)
    if (nowhere !== undefined) return nowhere
  } else {
    const open = im.open?.get(key)
    if (open !== undefined && ++ctx.rewalks > REWALKS) {
      ctx.reused++
      ctx.hits.add(open.low)
      return open.r
    }
  }
  const depth = ctx.walking++
  const { reused, unsettled } = ctx
  const since = ctx.open.length
  const walk = () => {
    im.following = depth
    ctx.followed[depth] = im
    const r = followImport(im, root, ctx, asker, ns, brief)
    im.following = undefined
    ctx.hits.delete(depth)
    // A macro is defined under the import's name for it (`use dep::mac as m;`).
    return ns === 'macro' && r?.kind === 'item' && r.macroName === undefined && im.segments.length > 0 ? { ...r, macroName: im.segments.at(-1) } : r
  }
  let r = walk()
  if (ctx.settling) {
    // What led nowhere still does as long as nothing has led anywhere: neither did the imports it met being followed.
    if (ctx.unsettled === unsettled && bindsNothing(im, r, ns, ctx)) nestedMap(ctx.nowhere, im).set(key, r)
    else {
      ctx.unsettled++
      ctx.nowhere.clear()
    }
  } else {
    const low = minHit(ctx)
    if (low > depth) {
      if (ctx.reused !== reused) {
        ctx.settling = true
        r = walk()
        ctx.settling = false
        ctx.nowhere.clear()
      }
      ;(im.answers ??= new Map()).set(key, r)
    }
    // Open until the import at `low` is done; a closure or list there instead drops what it is met by.
    if (low < depth && ctx.followed[low]?.following === low) {
      for (const o of ctx.open.slice(since)) o.low = low
      const o = { im, key, r, low }
      ctx.open.push(o)
      ;(im.open ??= new Map()).set(key, o)
    } else for (const o of ctx.open.splice(since)) o.im.open.delete(o.key)
  }
  ctx.walking--
  return r
}

const leafText = (l) => {
  if (l.alts !== undefined) return `any(${l.alts.map((alt) => cfgTextOf(alt) ?? '*').join(', ')})`
  const plain = l.many !== undefined ? manyText(l) : (l.value === null ? l.key : `${l.key} = "${l.value}"`)
  return l.neg ? `not(${plain})` : plain
}
const manyTexts = new WeakMap()
const manyText = (l) => upsert(manyTexts, l, () => {
  const text = `any(${l.many.map((alt) => cfgTextOf(alt) ?? '*').join(', ')})`
  return text.length > 4096 ? `any(${l.many.length} alternatives)` : text
})
function cfgTextOf(leaves) {
  const own = leaves.filter((l) => l.key !== 'variant')
  // What a variant is rather than all it isn't: a `cfg_if!` branch's own cfg, not the earlier branches' negations.
  const positive = own.filter((l) => l.alts === undefined && !l.neg)
  const anyPositive = own.filter((l) => l.alts !== undefined && l.alts.every((alt) => alt.every((m) => m.alts === undefined && !m.neg)))
  const shown = positive.length + anyPositive.length > 0 ? [...positive, ...anyPositive] : (own.length > 0 ? own : leaves)
  return joinCfgs([...new Set(shown.map((l) => (l.key === 'variant' ? l.value : leafText(l))))].toSorted())
}

function withAlternatives(found, asker) {
  const [first] = found
  const idOf = (answer) => (answer.kind === 'module' ? `mod ${answer.modulePath}` : answer.file)
  if (found.length === 1 || new Set(found.map((f) => idOf(f.answer)).filter((id) => id !== undefined)).size < 2) return first.inFull?.() ?? first.answer
  const keyed = new Map()
  const seen = new Set()
  for (const { answer, leaves, inFull } of found) {
    const id = idOf(answer)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    // Beside a module, an item's own alternatives count too (walkPath).
    const whole = (first.answer.kind === 'module' && answer.kind !== 'module' ? inFull?.() : undefined) ?? answer
    const textOf = () => cfgTextOf(leaves.leaves.filter((l) => asker === undefined || !asker.keys.has(leafKey(l))))
    keyed.set(freshKey(keyed, cfgKey(asker === undefined ? textOf() : upsert(asker.texts, leaves.key, textOf))), whole)
  }
  if (first.answer.kind === 'module') return { ...first.answer, branches: keyed }
  return { ...first.answer, alternatives: new Map([...keyed].filter(([, answer]) => answer.file !== undefined).map(([key, answer]) => [key, answer.file])) }
}

// Built lazily: a closure holds hundreds of modules, the first few answer.
function providedAll(root, at, name, seeing, ctx) {
  const memo = nestedMap(ctx.provided, root)
  const key = `${at}\0${name}\0${seeing}`
  const hit = memo.get(key)
  if (hit !== undefined) return hit
  const depth = ctx.walking++
  const closure = globClosure(root, at, seeing, ctx)
  ctx.walking--
  const list = new Lazy(function* () {
    yield* importsOf(root, at, name, seeing, ctx)
    // A `#[macro_export]` macro ranks by cfgs against a `pub use inner::m;` beside it (serde's docsrs-only copies).
    if (at === 'crate') for (const m of ctx.exportedMacros.get(root)?.get(name) ?? NONE) yield { answer: { kind: 'item', file: m.file }, leaves: m.leaves, ns: 'macro' }
    // Own items rank with named imports, ahead of what globs bring in, which never shadows them.
    const defs = ctx.defined.get(root)?.get(at)?.get(name)
    if (defs !== undefined) yield* defCandidates(root, at, defs, ctx)
    const having = ctx.having.get(root)?.get(name)
    if (having === undefined) return
    const positions = [...having].flatMap((module) => closureIndex(closure).get(module) ?? NONE)
    for (const i of positions.toSorted((x, y) => x - y)) {
      const reached = closure[i]
      for (const c of hasAll(root, reached.module, name, reached.seeing, ctx)) yield { ...c, through: reached.through, leaves: unionLeaves(reached.leaves, c.leaves, ctx.leafSets) }
    }
  }(), ctx)
  if (minHit(ctx) >= depth) memo.set(key, list)
  return list
}

const closureIndex = (closure) => (closure.index ??= Map.groupBy(closure.keys(), (i) => closure[i].module))

// Read again mid-element, it ends there and marks the computation under way hit: nothing built on that is kept.
class Lazy {
  constructor(gen, ctx) {
    this.gen = gen
    this.ctx = ctx
    this.out = []
    this.running = -1
  }

  get(i) {
    if (this.running !== -1) {
      this.ctx.hits.add(this.running)
      this.ctx.unsettled++
      return undefined
    }
    while (i >= this.out.length) {
      this.running = this.ctx.walking
      let next
      try {
        next = this.gen.next()
      } finally {
        this.running = -1
      }
      if (next.done) return undefined
      this.out.push(next.value)
    }
    return this.out[i]
  }

  * [Symbol.iterator]() {
    for (let i = 0; ; i++) {
      const c = this.get(i)
      if (c === undefined) return
      yield c
    }
  }
}

function hasAll(root, at, name, seeing, ctx) {
  const tree = ctx.trees.get(root)
  const sub = `${at}::${name}`
  const defs = ctx.defined.get(root)?.get(at)?.get(name)
  const macros = at === 'crate' ? ctx.exportedMacros.get(root)?.get(name) : undefined
  const imports = importsOf(root, at, name, seeing, ctx)
  if (!tree.has(sub) && defs === undefined && macros === undefined && imports.length === 0) return NONE
  const out = []
  if (tree.has(sub) && (ctx.modScope.get(root)?.get(sub) ?? 1) <= seeing) out.push({ answer: { kind: 'module', modulePath: sub, file: tree.get(sub) }, leaves: NO_LEAVES })
  if (defs !== undefined) out.push(...defCandidates(root, at, defs.filter((d) => d.scopeDepth <= seeing), ctx))
  for (const m of macros ?? NONE) out.push({ answer: { kind: 'item', file: m.file }, leaves: m.leaves })
  out.push(...imports)
  return out
}
const NONE = Object.freeze([])

function defCandidates(root, at, defs, ctx) {
  const own = ctx.trees.get(root).get(at)
  return [...defs.filter((d) => d.file === own), ...defs.filter((d) => d.file !== own)].map((d) => ({ answer: { kind: 'item', file: d.file }, leaves: d.leaves, ns: d.ns }))
}

function definedIn(root, at, name, ctx, asker, ns = null) {
  const defs = ctx.defined.get(root)?.get(at)?.get(name)
  const r = defs === undefined ? null : pick(defCandidates(root, at, defs, ctx), root, ctx, asker, ns === 'macro' ? null : ns)
  return r === VALUE_ONLY ? null : r
}

// For a module spread over cfg variant files (`#[cfg_attr(unix, path = …)]`): the asking file's own `use`s first.
function providedFrom(root, at, name, ctx, file, asker, ns = null, brief = false) {
  const of = ctx.imports.get(root)?.get(at)
  const files = of === undefined ? null : (of.files ??= new Set(importsIn(of).map((im) => im.file)))
  const seeing = at.split('::').length
  if (files === null || files.size === (files.has(file) ? 1 : 0)) return pick(providedAll(root, at, name, seeing, ctx), root, ctx, asker, ns, brief)
  const memo = nestedMap(ctx.provided, root)
  const key = `${at}\0${name}\0@${file}`
  let list = memo.get(key)
  if (list === undefined) {
    // Resolving this file's glob sources may ask this very question: meanwhile it reads as nothing, and isn't kept.
    const depth = ctx.walking++
    memo.set(key, { depth })
    const own = of.globs.filter((im) => im.file === file).map((im) => [im, globSource(im, root, ctx)]).filter(([, s]) => s?.kind === 'module')
    const cyclic = ctx.hits.delete(depth)
    ctx.walking--
    list = new Lazy(function* () {
      yield* importsOf(root, at, name, seeing, ctx, file)
      for (const [im, { modulePath: module }] of own) {
        const sees = commonDepth(at, module)
        for (const c of hasAll(root, module, name, sees, ctx)) yield { ...c, through: im.file, leaves: unionLeaves(im.leaves, c.leaves, ctx.leafSets) }
        for (const c of providedAll(root, module, name, sees, ctx)) yield { ...c, through: im.file, leaves: unionLeaves(im.leaves, c.leaves, ctx.leafSets) }
      }
      yield* providedAll(root, at, name, seeing, ctx)
    }(), ctx)
    if (!cyclic && minHit(ctx) >= depth) memo.set(key, list)
    else memo.delete(key)
  } else if (list.depth !== undefined) {
    ctx.hits.add(list.depth)
    ctx.unsettled++
    return null
  }
  return pick(list, root, ctx, asker, ns, brief)
}

function importsOf(root, at, name, seeing, ctx, onlyFile) {
  const named = ctx.imports.get(root)?.get(at)?.named.get(name)
  if (named === undefined) return NONE
  return named.filter((im) => im.scopeDepth <= seeing && (onlyFile === undefined || im.file === onlyFile)).map((im) => ({ import: im, through: im.file, leaves: im.leaves }))
}

function globClosure(root, at, seeing, ctx) {
  const memo = nestedMap(ctx.closures, root)
  const key = `${at}\0${seeing}`
  const hit = memo.get(key)
  // A cycle: empty for now, and the entry in progress is marked hit, as in globSource, pick and Lazy.
  if (hit?.depth !== undefined) {
    ctx.hits.add(hit.depth)
    ctx.unsettled++
    return []
  }
  if (hit !== undefined) return hit.value
  const compute = () => {
    const modules = []
    const seen = new Map([[key, null]])
    // A module reached again by another path (libc's `mod primitives`) is reachable under either: walked on from.
    const add = (k, entry) => {
      const known = seen.get(k)
      if (known === undefined) {
        seen.set(k, entry)
        modules.push(entry)
        return 'new'
      }
      if (known === null) return 'same'
      const either = eitherLeaves(known.leaves, entry.leaves, ctx.leafSets)
      if (either === known.leaves) return 'same'
      known.leaves = either
      return 'widened'
    }
    const reach = (module, sees, through, leaves) => {
      const k = `${module}\0${sees}`
      if (add(k, { module, seeing: sees, through, leaves }) === 'same') return
      const settled = memo.get(k)
      if (settled !== undefined && settled.depth === undefined) {
        for (const m of settled.value) add(`${m.module}\0${m.seeing}`, { module: m.module, seeing: m.seeing, through, leaves: unionLeaves(leaves, m.leaves, ctx.leafSets) })
        return
      }
      reachGlobs(module, sees, through, leaves)
    }
    const reachGlobs = (module, sees, through, leaves) => {
      for (const im of ctx.imports.get(root)?.get(module)?.globs ?? []) {
        if (im.scopeDepth > sees) continue
        const source = globSource(im, root, ctx)
        if (source?.kind === 'module') reach(source.modulePath, commonDepth(module, source.modulePath), through ?? im.file, unionLeaves(leaves, im.leaves, ctx.leafSets))
      }
    }
    reachGlobs(at, seeing, null, NO_LEAVES)
    return modules
  }
  // What was computed on a cyclic read may be short and is dropped; the hit entry is kept for stabilizeClosures.
  const depth = ctx.walking++
  memo.set(key, { depth })
  const value = compute()
  const cyclic = ctx.hits.delete(depth)
  ctx.walking--
  if (minHit(ctx) < depth) memo.delete(key)
  else memo.set(key, cyclic ? { value, cyclic, compute } : { value })
  return value
}

// Kept on the glob, unless the answer came out of an import cycle still being resolved.
function globSource(im, root, ctx) {
  if (im.source !== undefined) return im.source
  const depth = ctx.walking++
  const source = followImport(im, root, ctx)
  ctx.walking--
  if (minHit(ctx) >= depth) im.source = source
  return source
}

// A sysroot crate is an item, living here as far as the bundle knows.
function followImport(im, root, ctx, asker, ns = null, brief = false) {
  if (!im.absolute) {
    const r = walkPath(im.segments, root, im.module, ctx, { file: im.file, asker, ns, brief })
    if (r !== null && ns === 'macro' && r.kind === 'crate' && r.rest?.length > 0) return macroOfCrate(r.file, r.rest, ctx) ?? r
    if (r !== null) return r
  }
  const head = im.segments[0]
  if (NON_CRATE_LEADS.has(head)) return { kind: 'item', file: im.file }
  const target = ctx.crateOf(head, im.file).file
  if (!target) return null
  const macro = ns === 'macro' && im.segments.length > 1 ? macroOfCrate(target, im.segments.slice(1), ctx) : null
  return macro ?? { kind: 'crate', name: head, file: target }
}

function macroOfCrate(target, rest, ctx) {
  if (!ctx.trees.has(target)) return null
  const r = walkPath(['crate', ...rest], target, 'crate', ctx, { ns: 'macro', file: target, asker: ctx.files.get(target)?.asker })
  if (r === null || r === VALUE_ONLY || r.kind !== 'item') return null
  const macroName = r.macroName ?? rest.at(-1)
  if (!definesMacro(ctx, r.file, macroName)) return null
  return { kind: 'item', file: r.file, macroName, alternatives: macroAlternatives(ctx, r.alternatives, macroName) }
}

const definesMacro = (ctx, file, name) => ctx.fileMacros.get(file)?.has(name) === true
const macroAlternatives = (ctx, alternatives, name) => {
  const defining = new Map([...(alternatives ?? [])].filter(([, f]) => definesMacro(ctx, f, name)))
  return defining.size > 1 ? defining : undefined
}

// A value where a type or module is wanted (`log::info!` beside a `fn log`): the lead may still name a crate.
const VALUE_ONLY = Object.freeze({ kind: 'value' })
const onlyValues = (root, at, name, ctx) => {
  const defs = ctx.defined.get(root)?.get(at)?.get(name)
  return defs !== undefined && defs.every((d) => d.ns === 'value')
}

// Null when the lead doesn't anchor the path in `root`'s crate; a segment nothing provides is the module's item.
// `following`: the alternatives being followed, each with how much of the path was left after it. `walked`: what those
// already followed led to, for the branches that ask for the same again.
function walkPath(segments, root, from, ctx, options = {}, following = [], walked = null) {
  const branches = []
  const r = walkOnce(segments, root, from, ctx, options, branches)
  if (options.brief || branches.length === 0 || r === null || r === VALUE_ONLY || r.file === undefined) return r
  const alternatives = new Map()
  const note = (key, answer) => {
    for (const [k, f] of answer.alternatives ?? [[null, answer.file]]) {
      if (f !== undefined && !alternatives.values().some((v) => v === f)) alternatives.set(freshKey(alternatives, k === null ? key : `${key}, ${k}`), f)
    }
  }
  note([...branches[0].keyed.keys()][0], r)
  walked ??= new Map()
  for (const { keyed, rest } of branches) {
    // Met again on its own way from the crate root (a glob's `util::util` beside `mod util`), before any of what was
    // left after it is walked, an alternative only leads back to itself. Past that, it is asked for something else.
    const under = following.filter((f) => f.left <= rest.length)
    for (const [key, answer] of [...keyed].slice(1)) {
      if (answer.kind !== 'module') note(key, answer)
      else if (!under.some((f) => f.modulePath === answer.modulePath)) {
        const path = ['crate', ...answer.modulePath.split('::').slice(1), ...rest]
        const now = [...under, { modulePath: answer.modulePath, left: rest.length }]
        const asked = [path.join('::'), ...now.map((f) => `${f.modulePath} ${f.left}`).toSorted()].join('\0')
        const there = upsert(walked, asked, () => walkPath(path, root, from, ctx, options, now, walked))
        if (there !== null && there !== VALUE_ONLY) note(key, there)
      }
    }
  }
  return alternatives.size > 1 ? { ...r, alternatives } : r
}
function walkOnce(segments, root, from, ctx, { ns = null, file, asker, brief = false } = {}, branches) {
  const tree = ctx.trees.get(root)
  const head = segments[0]
  // A segment with more after it names a module or type: a `fn log` doesn't lead `log::info!`.
  const nsOf = (last) => (last ? ns : 'type')
  const isModule = (path, last) => tree.has(path) && !(last && ns === 'macro') // a `mod m` is no `m!`
  // Scopes are ancestors of `at`, so `from` sees as deep as it shares with `at`.
  const lookup = (at, name, want) => (at === from && file !== undefined ? providedFrom(root, at, name, ctx, file, asker, want, brief) : pick(providedAll(root, at, name, commonDepth(from, at), ctx), root, ctx, asker, want, brief))
  let cur = head === 'crate' ? ['crate'] : from.split('::')
  let i = head === 'crate' || head === 'self' ? 1 : 0
  let via
  // An answer, or undefined to go on into the module `p` names.
  const step = (p, at) => {
    via ??= { modulePath: at, consumed: i, through: p.through }
    if (p.kind === 'crate') return { ...p, via, rest: segments.slice(i + 1) }
    if (p.kind !== 'module') return { ...p, via }
    if (p.branches !== undefined) branches.push({ keyed: p.branches, rest: segments.slice(i + 1) })
    cur = p.modulePath.split('::')
    i++
    return undefined
  }
  if (!PATH_KEYWORDS.has(head) && !isModule(`${from}::${head}`, segments.length === 1)) {
    const want = nsOf(segments.length === 1)
    const p = lookup(from, head, want)
    if (p === null || p === VALUE_ONLY) {
      // An item of the module itself (`enum Kind { … } use Kind::*;`).
      const own = definedIn(root, from, head, ctx, asker, want)
      if (own !== null) return own
      if (want === 'type' && (p === VALUE_ONLY || onlyValues(root, from, head, ctx))) return VALUE_ONLY
      return segments.length === 1 && file !== undefined && definesMacro(ctx, file, head) ? { kind: 'item', file } : null
    }
    const r = step(p, from)
    if (r !== undefined) return r
  }
  while (segments[i] === 'super') {
    cur.pop()
    i++
    if (cur.length === 0) return null
  }
  while (i < segments.length) {
    const at = cur.join('::')
    const name = segments[i]
    const last = i === segments.length - 1
    const macro = at === 'crate' && last && ns !== 'macro' ? ctx.exportedMacro(root, name) : undefined
    const child = `${at}::${name}`
    const want = nsOf(last)
    let p
    if (isModule(child, last)) {
      // A child module the asker's build (presumably) doesn't compile, as serde's docsrs-only `mod de`, gives way.
      const sets = (ctx.moduleFiles.get(root)?.get(child) ?? [tree.get(child)]).map((f) => ctx.files.get(f)?.leaves).filter((set) => set !== undefined)
      const away = sets.length > 0 && sets.every((set) => deadFor(asker, set) || doubtful(asker, set))
      p = away ? lookup(at, name, want) : null
      if (p === null || p === VALUE_ONLY) {
        // Under cfgs the asker doesn't hold (`#[cfg(not(unix))] mod sys;`), what else binds the name is a branch too.
        if (!brief && !away && sets.length === 1 && !entailed(asker, sets[0]) && !hasCustom(sets[0].leaves, customKey)) {
          const other = lookup(at, name, want)
          if (other !== null && other !== VALUE_ONLY && !(other.kind === 'module' && other.modulePath === child)) branches.push({ keyed: new Map([[cfgKey(cfgTextOf(sets[0].leaves)), { kind: 'module', modulePath: child, file: tree.get(child) }], ['*', other]]), rest: segments.slice(i + 1) })
        }
        cur.push(name)
        i++
        continue
      }
    } else p = lookup(at, name, want)
    if (p === null || p === VALUE_ONLY) {
      if (macro !== undefined) return { kind: 'item', file: macro, via }
      const def = definedIn(root, at, name, ctx, asker, want)
      if (def !== null) return { ...def, via }
      if (want === 'type' && (p === VALUE_ONLY || onlyValues(root, at, name, ctx))) return VALUE_ONLY
      return { kind: 'item', file: tree.get(at), via }
    }
    const r = step(p, at)
    if (r !== undefined) return r
  }
  const modulePath = cur.join('::')
  return { kind: 'module', modulePath, file: tree.get(modulePath), via }
}

function opaqueGlobsOf(root, ctx) {
  return upsert(ctx.opaqueGlobs, root, () => {
    const index = new Map()
    for (const [module, of] of ctx.imports.get(root) ?? []) {
      for (const im of of.globs) {
        if (NON_CRATE_LEADS.has(im.segments[0])) continue
        const source = globSource(im, root, ctx)
        if (source === null || source.kind === 'crate') upsert(index, module, () => []).push({ im, source })
      }
    }
    return index
  })
}

// A glob that may bring `lead` in (`use syn::*;`) makes it no missing crate. Re-entered, it reads as no.
function globMayProvide(root, at, lead, ctx) {
  const memo = nestedMap(ctx.opaque, root)
  const key = `${at}\0${lead}`
  if (memo.has(key)) return memo.get(key)
  memo.set(key, false)
  const reach = upsert(memo, `${at}\0`, () => {
    const seeing = at.split('::').length
    const closure = globClosure(root, at, seeing, ctx)
    const positions = closureIndex(closure)
    const out = { unseen: new Set(), crates: [] }
    for (const [module, globs] of opaqueGlobsOf(root, ctx)) {
      let sees = module === at ? seeing : -1
      for (const i of positions.get(module) ?? NONE) sees = Math.max(sees, closure[i].seeing)
      if (sees === -1) continue
      for (const { im, source } of globs) {
        if (im.scopeDepth > sees) continue
        if (source === null) out.unseen.add(im.segments[0])
        else out.crates.push({ im, source })
      }
    }
    return out
  })
  const inCrate = (file, module) => !ctx.trees.has(file) || hasAll(file, module, lead, 1, ctx).length > 0 || providedAll(file, module, lead, 1, ctx).get(0) !== undefined || globMayProvide(file, module, lead, ctx)
  let answer = reach.unseen.size > (reach.unseen.has(lead) ? 1 : 0)
  for (const { im, source } of reach.crates) {
    if (answer || im.segments[0] === lead) break
    const rest = source.via === undefined ? im.segments.slice(1) : []
    const there = rest.length === 0 || !ctx.trees.has(source.file) ? { kind: 'module', modulePath: 'crate' } : walkPath(['crate', ...rest], source.file, 'crate', ctx)
    if ((there?.kind === 'module' && inCrate(source.file, there.modulePath)) || (there?.kind === 'crate' && inCrate(there.file, 'crate'))) answer = true
  }
  memo.set(key, answer)
  return answer
}

const NO_BINDINGS = new Set()
function resolvePathRef(ref, file, bindings, ctx) {
  const { segments, absolute, inlinePath } = ref
  const here = ctx.files.get(file)
  const from = here ? [here.modulePath, ...inlinePath].join('::') : null
  const opts = { ns: ref.macroCall ? 'macro' : null, file, asker: here?.asker }
  let valueOnly = false
  if (!absolute && here) {
    const r = walkPath(segments, here.root, from, ctx, opts)
    if (r === VALUE_ONLY) valueOnly = true // bound here, but as a value: `log::…` names the crate
    else if (r !== null && r.kind === 'crate' && ref.macroCall && r.rest?.length > 0) return { ...r, macro: macroOfCrate(r.file, r.rest, ctx) }
    else if (r !== null) return r
  }
  const lead = crateLead(ref, valueOnly ? NO_BINDINGS : bindings)
  if (lead === null) return null
  const name = ctx.externPrelude.get(here?.root)?.get(lead) ?? lead
  if (name === 'self') {
    const r = walkPath(['crate', ...segments.slice(1)], here.root, from, ctx, opts)
    return r === VALUE_ONLY ? null : r
  }
  const { file: target, alternatives } = ctx.crateOf(name, file)
  if (target) return { kind: 'crate', name, file: target, alternatives, macro: ref.macroCall && segments.length > 1 ? macroOfCrate(target, segments.slice(1), ctx) : null }
  // At the crate root an exported macro is an item (anyhow's `pub use anyhow as format_err;`).
  const macro = segments.length === 1 && from === 'crate' ? ctx.exportedMacro(here.root, lead) : undefined
  if (macro !== undefined) return { kind: 'item', file: macro }
  // A glob into a crate not in-tree (`use serde::*;`) may bring the lead in, unless the package declares that crate.
  return here && !ctx.declaresCrate(name, file) && globMayProvide(here.root, from, lead, ctx) ? null : { kind: 'unresolved', name }
}

const note = (map, root, name, module) => upsert(nestedMap(map, root), name, () => new Set()).add(module)

// Bundle import keys can't contain '/'; a cfg predicate practically never does, but fail safe.
const cfgKey = (cfg) => (cfg ?? '*').replaceAll('/', '|')
const freshKey = (map, base) => {
  let key = base
  for (let k = 2; map.has(key); k++) key = `${base}#${k}`
  return key
}

function* callersOf(name, templateCalls, seen = new Set()) {
  if (seen.has(name)) return
  seen.add(name)
  yield name
  for (const [caller, called] of templateCalls) if (called.has(name)) yield* callersOf(caller, templateCalls, seen)
}

// A package's own `quote!` is invoked everywhere in it. A template's `mod` is declared in each module invoking the
// macro, of its own package unless `#[macro_export]`ed: a macro of the same name elsewhere is likely another.
function templateRules(ctx) {
  const packageOf = memoized((path) => (ctx ? ctx.packageInfo(path)?.dir ?? '.' : path.startsWith(`${VENDOR_DIR}/`) ? path.split('/', 2).join('/') : '.'))
  const own = new Map()
  const skippedIn = new Map()
  const invokers = new Map()
  const calls = new Map()
  const scans = new Map()
  const mods = new Map()
  // The outermost call sites, as rustc resolves a call in a template.
  const invokersOf = (name) => new Set(callersOf(name, calls).flatMap((n) => invokers.get(n) ?? []))
  return {
    packageOf,
    mods,
    invokersOf,
    ownIn: (path) => own.get(packageOf(path)),
    noteOwn(path, items, rescan = () => {}) {
      const pkg = packageOf(path)
      if (items.skipped.size > 0) upsert(skippedIn, pkg, () => new Set()).add(path)
      for (const m of items.macros) {
        if (!TEMPLATE_MACROS.has(m.name)) continue
        const names = upsert(own, pkg, () => new Set())
        if (names.has(m.name)) continue
        names.add(m.name)
        for (const f of skippedIn.get(pkg) ?? []) if (f !== path) rescan(f)
      }
    },
    // Calls by path are matched by name: a `$crate::m!` resolves where the macro is invoked as surely as `m!`.
    note(path, items) {
      scans.set(path, items)
      for (const name of items.callSites.keys()) upsert(invokers, name, () => new Set()).add(path)
      for (const m of items.macros) for (const name of [...m.calls, ...m.pathCalls]) upsert(calls, m.name, () => new Set()).add(name)
      for (const decl of items.mods) {
        if (decl.template !== null) mods.set(`${path}\0${decl.at}`, { decl, from: path, exported: items.macros.some((m) => m.name === decl.template && m.exported) })
      }
    },
    hostsOf: ({ decl, from, exported }) => [...invokersOf(decl.template)].filter((f) => exported || packageOf(f) === packageOf(from)),
    copiesIn(decl, f) {
      const sites = [...callersOf(decl.template, calls)].flatMap((n) => scans.get(f).callSites.get(n) ?? []).toSorted((a, b) => a.offset - b.offset)
      const byModule = new Map()
      for (const site of sites) upsert(byModule, site.inlinePath.join('::'), () => site)
      if (byModule.size === 0) byModule.set('', { offset: Infinity, inlinePath: [], inlineDirs: [] })
      const keep = (list) => list.slice(decl.templateDepth)
      return [...byModule.values()].map((site) => ({ ...decl, inlinePath: [...site.inlinePath, ...keep(decl.inlinePath)], inlineDirs: [...site.inlineDirs, ...keep(decl.inlineDirs)], offset: site.offset }))
    },
  }
}

const DEFAULT_UNITS = new Set([TARGET_UNIT])
const unitsOf = (units, rel) => units?.get(rel) ?? DEFAULT_UNITS
function addTo(map, file, more) {
  const grew = !map.has(file) || !more.isSubsetOf(map.get(file))
  const have = upsert(map, file, () => new Set())
  for (const u of more) have.add(u)
  return grew
}
// A proc-macro crate is compiled for the host, as cargo builds it.
function withEntryUnits(units, entries, ctx) {
  const out = units ?? new Map()
  for (const e of entries) if (!out.has(e)) out.set(e, new Set([ctx?.unitOfCrate(e, TARGET_UNIT) ?? TARGET_UNIT]))
  return out
}

// Interned per (package, test, units), so a scan of the same build is reused.
const buildMemo = new WeakMap()
const NO_CTX = {}
function buildOf(rel, ctx, units = null) {
  const test = ctx ? ctx.isTestTarget(rel) : isTestTargetPath('.', rel)
  const set = unitsOf(units, rel)
  const key = `${ctx?.packageInfo(rel)?.dir ?? ''}\0${test}\0${[...set].toSorted().join()}`
  const memo = nestedMap(buildMemo, ctx ?? NO_CTX)
  return upsert(memo, key, () => {
    const one = (unit) => ({ features: ctx?.featuresFor(rel, unit) ?? null, maybeFeatures: ctx?.maybeFeaturesFor(rel, unit) ?? null, target: ctx?.platformOf(unit)?.cfgs ?? null })
    const each = [...set].map(one)
    return each.length === 1 ? { ...each[0], test } : { units: each, test }
  })
}

// The tree pass reuses the walk's scan; content is compared too, as a caller may edit a map it reuses.
const scanCache = new WeakMap()
function cachedScan(sources, path, content, build, own = new Set()) {
  const cache = nestedMap(scanCache, sources)
  const templates = TEMPLATE_MACROS.difference(own)
  const key = `${path}\0${[...templates].join()}`
  const hit = cache.get(key)
  if (hit && hit.content === content && hit.build === build) return hit.items
  const items = scanRustItems(content, { ...build, templates })
  cache.set(key, { build, content, items })
  return items
}

export function buildRustTree(sources, { roots = [], baseDir = null, cargo = null, formats = null, units: given = null } = {}) {
  const ctx = cargo ?? (baseDir ? createCargoContext(baseDir, { entries: roots }) : null)
  const units = withEntryUnits(given, roots, ctx)
  const rootSet = crateRoots(sources, roots, ctx)
  const resolutions = new Map()
  const missing = []
  const scanned = new Map()
  for (const [path, content] of sources) {
    if (!formats?.has(path)) scanned.set(path, cachedScan(sources, path, content, buildOf(path, ctx, units)))
  }
  const templates = templateRules(ctx)
  const { packageOf } = templates
  for (const [path, items] of scanned) templates.noteOwn(path, items)
  for (const [path, items] of scanned) {
    const own = items.skipped.size > 0 ? templates.ownIn(path) : undefined
    if (own === undefined || own.isDisjointFrom(items.skipped)) continue
    scanned.set(path, cachedScan(sources, path, sources.get(path), buildOf(path, ctx, units), own))
  }
  for (const [path, items] of scanned) templates.note(path, items)
  const hosted = new Map()
  const hostedAway = new Set()
  for (const t of templates.mods.values()) {
    const hosts = templates.hostsOf(t)
    if (hosts.length > 0) hostedAway.add(t.decl)
    for (const f of hosts) for (const copy of templates.copiesIn(t.decl, f)) upsert(hosted, f, () => []).push({ ...copy, definedIn: t.from })
  }
  const modsOf = (path) => [...scanned.get(path).mods.filter((d) => !hostedAway.has(d)), ...(hosted.get(path) ?? [])]
  // A `mod` an `include!`d file declares resolves beside it, as rustc does: like a `#[path]`-loaded file's.
  const pathLoaded = new Set()
  for (const [path, items] of scanned) {
    for (const inc of items.includes) {
      if (inc.kind !== 'include') continue
      const file = includeTarget(inc, path, ctx)
      if (file !== null && file !== path && sources.has(file)) pathLoaded.add(file)
    }
  }
  // `#[path]`-named files own their directory: found before any default lookup, to a fixed point as they nest.
  const modOpts = { knownSources: sources, roots: rootSet, pathLoaded }
  const declsOf = (path, decl) => resolveModDecl(decl, path, { ...modOpts, boundary: boundaryOf(path, ctx) })
  for (let size = -1; size !== pathLoaded.size;) {
    size = pathLoaded.size
    for (const path of scanned.keys()) {
      for (const decl of modsOf(path)) {
        if (decl.paths.length === 0) continue
        for (const t of declsOf(path, decl)) if (t.explicit) pathLoaded.add(t.file)
      }
    }
  }
  // Relative to each file in effect invoking the template; every definition of a name counts.
  const includeEdges = new Map()
  for (const items of scanned.values()) {
    for (const m of items.macros) {
      if (m.includes.length === 0) continue
      const incs = m.includes.map((inc) => ({ ...inc, conditional: true }))
      for (const f of templates.invokersOf(m.name)) upsert(includeEdges, f, () => []).push(...incs)
    }
  }
  const mountCfgs = new Map()
  for (const [path, items] of scanned) {
    const byCfg = new Map()
    const cfgsHere = nestedMap(mountCfgs, path)
    const specMap = new Map()
    for (const decl of modsOf(path)) {
      const spec = `mod ${[...decl.inlinePath, decl.name].join('::')}`
      const targets = declsOf(path, decl)
      if (targets.length === 0) {
        // A cfg-gated module may be compiled out: tolerated.
        if (!decl.conditional) {
          console.warn(`[loader.rust] Missing module: ${decl.name} from ${path}`)
          missing.push({ spec, from: path })
        }
        continue
      }
      const keyed = nestedMap(byCfg, spec)
      const byFile = nestedMap(cfgsHere, spec)
      for (const t of targets) {
        const cfg = t.cfg ?? decl.cfg ?? null
        const base = cfgKey(cfg ?? (decl.macro === null ? null : `${decl.macro}!`))
        let key = base
        for (let k = 2; keyed.has(key) && keyed.get(key) !== t.file; k++) key = `${base}#${k}`
        if (!keyed.has(key)) keyed.set(key, t.file)
        const via = decl.definedIn === undefined ? undefined : [...cfgsHere.values()].flatMap((m) => m.get(decl.definedIn) ?? [])
        upsert(byFile, t.file, () => []).push({ cfg, macro: decl.macro, via })
      }
      specMap.set(spec, byFile.size === 1 ? [...byFile.keys()][0] : keyed)
    }
    for (const inc of [...items.includes, ...(includeEdges.get(path) ?? [])]) {
      const file = includeTarget(inc, path, ctx)
      if (file !== null && file !== path && sources.has(file)) specMap.set(`${inc.kind} ${inc.path}`, file)
      else if (!inc.conditional) console.warn(`[loader.rust] Missing include: ${inc.path} from ${path}`)
    }
    if (items.unfollowed > 0) console.warn(`[loader.rust] ${items.unfollowed} include${items.unfollowed === 1 ? '' : 's'} in ${path} name${items.unfollowed === 1 ? 's' : ''} a path the loader can't follow (not a literal)`)
    resolutions.set(path, specMap)
  }

  const gatesByPackage = new Map()
  for (const [path, items] of scanned) {
    for (const m of items.macros) {
      if (m.gate === undefined) continue
      const gates = nestedMap(gatesByPackage, packageOf(path))
      gates.set(m.name, gates.has(m.name) && gates.get(m.name) !== m.gate ? null : m.gate)
    }
  }
  const gatesOf = (path) => gatesByPackage.get(packageOf(path)) ?? null
  const { trees, files } = buildModuleTrees(sources, resolutions, rootSet, new Map([...scanned].map(([p, items]) => [p, items.inlineModules])), mountCfgs, gatesOf)
  const leafSets = new Map()
  const askerSets = new Map()
  // Known platform cfgs hold for a file; one compiled for both target and host knows them only when they are one.
  const leavesOfCfgs = memoized((cfgs) => leafSet([...cfgs].flatMap(cfgLeaves).filter((l) => TARGET_CFG_KEYS.has(l.key)), leafSets))
  const platformCfgsOf = (path) => {
    const each = new Set([...unitsOf(units, path)].map((u) => ctx?.platformOf(u)?.cfgs ?? null))
    return each.size === 1 ? [...each][0] : null
  }
  for (const [path, f] of files) {
    f.leaves = leafSet(f.leaves, leafSets)
    const cfgs = platformCfgsOf(path)
    const joined = cfgs === null ? f.leaves : unionLeaves(f.leaves, leavesOfCfgs(cfgs), leafSets)
    // A file the target rules out (tokio's atomic_u64_as_mutex.rs on a 64-bit target) asks under its own cfgs. One
    // whose own contradict each other is compiled nowhere: every candidate is compatible with it, none certain.
    const set = joined !== f.leaves && cfgExclusive(joined.leaves, joined.leaves) && !cfgExclusive(f.leaves.leaves, f.leaves.leaves) ? f.leaves : joined
    const build = buildOf(path, ctx, units)
    // A build is one package's, so it tells the cfgs that package may set too.
    f.asker = upsert(nestedMap(askerSets, set), build, () => {
      const settable = ctx?.cfgsSetFor(path)
      const custom = (key) => customKey(key) && !settable?.any && !settable?.names.has(key)
      return { set, keys: new Set(set.leaves.map(leafKey)), compat: new Map(), sure: new Map(), doubt: new Map(), dead: new Map(), texts: new Map(), build, deadHere: deadUnder(set.leaves, build), contradictory: cfgExclusive(set.leaves, set.leaves), custom }
    })
  }
  const moduleFiles = new Map()
  for (const [path, f] of files) upsert(nestedMap(moduleFiles, f.root), f.modulePath, () => []).push(path)
  const imports = new Map()
  const defined = new Map()
  const modScope = new Map()
  const exportedMacros = new Map()
  const fileMacros = new Map()
  const externPrelude = new Map()
  const itemLeaves = (here, x, path) => unionLeaves(here.leaves, leafSet([...cfgLeaves(x.cfg), ...gateLeaves(x.macro, gatesOf(path))], leafSets), leafSets)
  const scopeDepthOf = (vis, modulePath) => visibilityScope(vis, modulePath).split('::').length
  // Bare `name!` calls resolve in textual scope, as in rustc: a `macro_rules!` is in scope to the end of its file,
  // in the files the `mod`s after it mount, and past a `#[macro_use] mod` in the mounting file.
  const mounts = new Map()
  const macroUseMods = new Map()
  // In tree order, so among several files defining or importing a name for one module the tree's own comes first.
  for (const [path, here] of files) {
    const items = scanned.get(path)
    if (items === undefined) continue
    for (const im of items.imports) {
      // A template's `use $crate::…` is the invoking module's; others stay (serde's whole root is in a macro).
      if (im.template === true) continue
      const modulePath = [here.modulePath, ...im.inlinePath].join('::')
      const of = upsert(nestedMap(imports, here.root), modulePath, () => ({ named: new Map(), globs: [] }))
      const entry = { ...im, file: path, module: modulePath, scopeDepth: scopeDepthOf(im.vis, modulePath), leaves: itemLeaves(here, im, path) }
      if (im.glob) of.globs.push(entry)
      else if (im.binding !== null) upsert(of.named, im.binding, () => []).push(entry)
    }
    for (const d of items.defined) {
      const modulePath = [here.modulePath, ...d.inlinePath].join('::')
      const names = nestedMap(nestedMap(defined, here.root), modulePath)
      upsert(names, d.name, () => []).push({ file: path, scopeDepth: scopeDepthOf(d.vis, modulePath), ns: d.ns, leaves: itemLeaves(here, d, path) })
    }
    const scopes = nestedMap(modScope, here.root)
    const specMap = resolutions.get(path)
    for (const decl of modsOf(path)) {
      const parent = [here.modulePath, ...decl.inlinePath].join('::')
      const modulePath = `${parent}::${decl.name}`
      if (!scopes.has(modulePath)) scopes.set(modulePath, scopeDepthOf(decl.vis, parent))
      const target = specMap.get(`mod ${[...decl.inlinePath, decl.name].join('::')}`)
      if (target === undefined) continue
      const { offset, at } = decl
      const mountedFiles = [...importTargetFiles(target)].filter((f) => f !== path)
      for (const f of mountedFiles) if (!mounts.has(f)) mounts.set(f, { parent: path, offset, at })
      if (decl.macroUse) upsert(macroUseMods, path, () => []).push({ offset, at, files: mountedFiles })
    }
    for (const [spec, target] of specMap) {
      if (spec.startsWith('include ') && !mounts.has(target)) mounts.set(target, { parent: path, offset: Infinity, at: Infinity })
    }
    for (const [inline, vis] of items.inlineModuleVis) {
      const modulePath = `${here.modulePath}::${inline}`
      if (!scopes.has(modulePath)) scopes.set(modulePath, scopeDepthOf(vis, modulePath.slice(0, modulePath.lastIndexOf('::'))))
    }
    fileMacros.set(path, new Set(items.macros.map((m) => m.name)))
    for (const m of items.macros) {
      if (!m.exported) continue
      upsert(nestedMap(exportedMacros, here.root), m.name, () => []).push({ file: path, leaves: itemLeaves(here, m, path) })
    }
    if (here.modulePath === 'crate') {
      const prelude = nestedMap(externPrelude, here.root)
      for (const e of items.externCrates) {
        // `extern crate self as x;` puts this crate's root in the prelude as `x` (kept as `self`).
        const named = e.name === 'self' ? e.alias !== null : !NON_CRATE_LEADS.has(e.name)
        if (e.inlinePath.length === 0 && named && !prelude.has(e.alias ?? e.name)) prelude.set(e.alias ?? e.name, e.name)
      }
    }
  }
  const exporting = new Set()
  const macroExports = memoized((file) => {
    const out = new Map()
    if (exporting.has(file)) return out
    exporting.add(file)
    for (const { files: mountedFiles } of macroUseMods.get(file) ?? []) for (const f of mountedFiles) for (const [name, where] of macroExports(f)) out.set(name, where)
    for (const name of fileMacros.get(file) ?? []) out.set(name, file)
    return out
  })
  // `offset` is where an item stands, `at` where it is written: they differ for what a template emits (serde's `tri`).
  const fileEvents = memoized((file) => [
    ...(scanned.get(file)?.macros ?? []).map((m) => ({ offset: m.offset, at: m.at, macros: new Map([[m.name, file]]) })),
    ...(macroUseMods.get(file) ?? []).map((u) => ({ offset: u.offset, at: u.at, macros: new Map(u.files.flatMap((f) => [...macroExports(f)])) })),
  ].toSorted((a, b) => a.offset - b.offset || a.at - b.at))
  const before = (e, offset, at) => e.offset < offset || (e.offset === offset && e.at < at)
  const macroAt = (file, name, offset, scope) => fileEvents(file).findLast((e) => before(e, offset, offset) && e.macros.has(name))?.macros.get(name) ?? scope.get(name)
  const inheriting = new Set()
  const inherited = memoized((file) => {
    const mount = mounts.get(file)
    if (mount === undefined || inheriting.has(file)) return new Map()
    inheriting.add(file)
    const out = new Map(inherited(mount.parent))
    // The later definition of a name shadows the earlier, whichever kind each is.
    for (const e of fileEvents(mount.parent)) {
      if (!before(e, mount.offset, mount.at)) break
      for (const [name, where] of e.macros) out.set(name, where)
    }
    return out
  })
  // Per (name, file), asked once per reference: renames, a build script's tables and platforms differ by file.
  const crates = new Map()
  const crateOf = (name, from) => upsert(crates, `${name}\0${from}`, () => {
    const found = ctx ? ctx.crateCandidates(name, from, { roots: files.get(from)?.roots ?? null, units: unitsOf(units, from) }) : []
    const file = found[0]?.file ?? resolveVendoredCrate(name, { knownSources: sources })
    return { file, alternatives: found.length > 1 ? new Map(found.map((c) => [cfgKey(c.key), c.file])) : undefined }
  })
  const macroUseCrates = memoized((root) => (scanned.get(root)?.externCrates ?? []).filter((e) => e.macroUse && !NON_CRATE_LEADS.has(e.name)).map((e) => crateOf(e.name, root).file).filter(Boolean))
  // Per crate root, name → the modules with anything of the name: what hasAll may answer for.
  const having = new Map()
  for (const [root, tree] of trees) {
    for (const modulePath of tree.keys()) {
      const cut = modulePath.lastIndexOf('::')
      if (cut !== -1) note(having, root, modulePath.slice(cut + 2), modulePath.slice(0, cut))
    }
  }
  for (const [root, byModule] of defined) for (const [module, names] of byModule) for (const name of names.keys()) note(having, root, name, module)
  for (const [root, byModule] of imports) for (const [module, of] of byModule) for (const name of of.named.keys()) note(having, root, name, module)
  for (const [root, byName] of exportedMacros) for (const name of byName.keys()) note(having, root, name, 'crate')
  const declaresCrate = (name, from) => ctx?.declaresCrate?.(name, from) === true
  const exportedMacro = (root, name) => exportedMacros.get(root)?.get(name)?.[0].file
  const pathCtx = { trees, moduleFiles, files, crateOf, declaresCrate, imports, defined, modScope, exportedMacro, exportedMacros, fileMacros, externPrelude, leafSets, having, provided: new Map(), closures: new Map(), opaque: new Map(), opaqueGlobs: new Map(), walking: 0, hits: new Set(), followed: [], open: [], rewalks: 0, reused: 0, settling: false, nowhere: new Map(), unsettled: 0 }
  const resolveAll = () => {
    const out = new Map()
    const unresolved = new Set()
    const wanted = new Map()
    for (const [path, items] of scanned) {
      const specMap = new Map(resolutions.get(path))
      out.set(path, specMap)
      const add = (spec, target, alternatives) => {
        if (specMap.has(spec)) return
        if (alternatives !== undefined) {
          const keyed = new Map([...alternatives].filter(([, f]) => f !== path && sources.has(f)))
          const distinct = new Set(keyed.values())
          if (distinct.size > 1) {
            specMap.set(spec, keyed)
            return
          }
          if (distinct.size === 1) [target] = distinct
        }
        if (target && target !== path && sources.has(target)) specMap.set(spec, target)
      }
      // A root the walk didn't load, or loaded as fewer units than this file names it as: the caller may load it again.
      const addCrate = (name, target, alternatives) => {
        add(`use ${name}`, target, alternatives)
        if (!ctx) return // every crate named is one of `sources` then
        for (const file of alternatives?.values() ?? [target]) {
          const want = new Set([...unitsOf(units, path)].map((u) => ctx.unitOfCrate(file, u)))
          const have = sources.has(file) ? unitsOf(units, file) : new Set()
          if (!want.isSubsetOf(have)) for (const u of want) upsert(wanted, file, () => new Set()).add(u)
        }
      }
      // An uppercase lead is an `Enum::Variant` import, not a crate.
      const noteUnresolved = (name) => {
        if (!OTHER_SYSROOT_CRATES.has(name) && /^[a-z_]/u.test(name)) unresolved.add(name)
      }
      const here = files.get(path)
      const via = new Map()
      for (const ref of items.refs) {
        const r = resolvePathRef(ref, path, items.bindings, pathCtx)
        if (r === null) continue
        if (r.kind === 'crate') {
          addCrate(r.name, r.file, r.alternatives)
          if (r.macro) add(`${ref.spec}!`, r.macro.file, r.macro.alternatives)
        }
        else if (r.kind === 'unresolved') {
          // Only a `use`, or the package declaring a dependency of that name, reliably says a lead names a crate.
          if (ref.fromUse || declaresCrate(r.name, path)) noteUnresolved(r.name)
          continue
        } else add(ref.macroCall ? `${ref.spec}!` : ref.spec, r.file, r.alternatives) // `crate::helper!()` beside `crate::helper()`: two edges
        // Not the crate root, which every file of the crate hangs off anyway.
        const v = r.via
        if (v && v.consumed > 0 && v.through !== path && v.through !== here.root && v.through !== r.file && !via.has(v.through)) {
          via.set(v.through, ref.segments.slice(0, v.consumed).join('::'))
        }
      }
      for (const { name } of items.externCrates) {
        if (NON_CRATE_LEADS.has(name)) continue
        const { file: target, alternatives } = crateOf(name, path)
        if (target) addCrate(name, target, alternatives)
        else noteUnresolved(name)
      }
      // A bare `name!`: in textual scope, else what the imports bring in (a sibling's `macro_rules! vec` isn't `vec!`).
      if (here !== undefined) {
        const above = inherited(path)
        const macroFileAt = (name, offset) => {
          const inScope = macroAt(path, name, offset, above) ?? (here.modulePath === 'crate' ? exportedMacro(here.root, name) : undefined)
          if (inScope !== undefined) return { file: inScope, name }
          const byPath = walkPath([name], here.root, here.modulePath, pathCtx, { ns: 'macro', file: path, asker: here.asker })
          const as = byPath?.macroName ?? name
          if (byPath?.file !== undefined && definesMacro(pathCtx, byPath.file, as)) return { file: byPath.file, name: as, alternatives: macroAlternatives(pathCtx, byPath.alternatives, as) }
          for (const crate of macroUseCrates(here.root)) {
            const macro = macroOfCrate(crate, [name], pathCtx)
            if (macro !== null) return { file: macro.file, name: macro.macroName, alternatives: macro.alternatives }
          }
          return undefined
        }
        for (const [name, offsets] of items.calls) {
          // Scope is decided per call; the bare calls in the invoked macro's template are made here too.
          const found = new Map()
          for (const offset of offsets) {
            const seen = new Set()
            const expand = (called) => {
              if (seen.has(called)) return
              seen.add(called)
              const macro = macroFileAt(called, offset)
              if (macro === undefined) return
              found.set(`${called}!\0${macro.file}`, [`${called}!`, macro.file, macro.alternatives])
              for (const m of scanned.get(macro.file)?.macros ?? []) if (m.name === macro.name) for (const inner of m.calls) expand(inner)
            }
            expand(name)
          }
          for (const [spec, file, alternatives] of found.values()) add(spec, file, alternatives)
        }
      }
      // A module whose import a path went through is a dependency too (bitflags' `$crate::__private::serde`).
      const targets = new Set(specMap.values().flatMap(importTargetFiles))
      for (const [owner, spec] of via) if (!targets.has(owner)) add(spec, owner)
    }
    return { out, unresolved, wanted }
  }
  let { out, unresolved, wanted } = resolveAll()
  if (stabilizeClosures(pathCtx)) ({ out, unresolved, wanted } = resolveAll())
  return { sources, resolutions: out, missing, unresolvedCrates: unresolved, wantedRoots: [...wanted.keys()], wantedUnits: wanted }
}

// resolveModPath gates on isFile so a dir is normally never queued; EISDIR is guarded anyway.
const RUST_SKIPPED = { ENOENT: '[loader.rust] Missing file', EISDIR: '[loader.rust] Skipping directory reference' }

// Reads each file once into `sources`, an earlier walk's too: a file now compiled as more units is gone through again.
export async function collectRustFilesFromDisk(baseDir, entries, { cargo = null, formats = null, sources = new Map(), units = new Map(), crateRoots: rootsOf = new Map(), unloaded = new Set(), host = diskHost } = {}) {
  const realBase = host.realpath(baseDir)
  const roots = new Set(entries)
  const pathLoaded = new Set()
  const assets = new Map()
  const rustFiles = new Set(entries)
  const ctx = cargo ?? createCargoContext(baseDir, { entries, files: host })
  const modOpts = { baseDir, host, roots, pathLoaded }
  // A vendored crate's files must really lie in its package, symlinks included.
  const boundaries = new Map(entries.map((e) => [e, boundaryOf(e, ctx)]))
  const realDirs = new Map()
  // Template definitions and invocations arrive in any order, so each side is kept and paired.
  const templates = templateRules(ctx)
  const templateIncludes = new Map()
  withEntryUnits(units, entries, ctx)
  for (const e of entries) addTo(rootsOf, e, new Set([e]))
  // Files walked before and now compiled as more units, or in more crates: what they name may change.
  const revisit = new Set(entries.filter((e) => sources.has(e) && !formats?.has(e)))

  let next = entries
  const queue = (from, file, { rust, within = boundaryOf(from, ctx), as = unitsOf(units, from), crate = null }) => {
    if (rust) {
      rustFiles.add(file)
      // Named as Rust source after being carried as an asset: read again, as source.
      if (assets.delete(file) && sources.has(file)) {
        sources.delete(file)
        formats?.delete(file)
      }
    }
    if (!boundaries.has(file)) boundaries.set(file, within)
    const inCrates = addTo(rootsOf, file, crate === null ? rootsOf.get(from) ?? new Set([from]) : new Set([crate]))
    const grew = addTo(units, file, as) || inCrates
    if (!sources.has(file)) next.push(file)
    else if (grew && rust && !formats?.has(file)) revisit.add(file)
  }
  const includeFrom = (inc, from) => {
    const file = includeTarget(inc, from, ctx)
    if (file === null || file === from) return
    // A FIFO or device named would hang the read; a missing file is the tree pass's to report.
    if (!sources.has(file) && !isFile(join(baseDir, file), host)) return
    if (inc.kind === 'include') {
      pathLoaded.add(file) // its own `mod`s resolve beside it, as rustc has it
      queue(from, file, { rust: true })
    } else if (!rustFiles.has(file) && !sources.has(file)) {
      assets.set(file, inc.kind)
      queue(from, file, { rust: false })
    }
  }
  const modFrom = (decl, from) => {
    for (const { file, explicit } of resolveModDecl(decl, from, { ...modOpts, boundary: boundaryOf(from, ctx) })) {
      if (explicit) pathLoaded.add(file)
      queue(from, file, { rust: true })
    }
  }
  // Template by template, in the order each was first noted.
  const templateMods = () => Map.groupBy(templates.mods.values(), (t) => t.decl.template).values().flatMap((ts) => ts)
  const expandTemplates = () => {
    for (const [name, incs] of templateIncludes) {
      for (const f of templates.invokersOf(name)) for (const inc of incs) includeFrom(inc, f)
    }
    for (const t of templateMods()) for (const f of templates.hostsOf(t)) for (const copy of templates.copiesIn(t.decl, f)) modFrom(copy, f)
  }

  // A template's `mod`s nothing in its package invokes stand beside its definition, walked once nothing else is left.
  const placed = new Set()
  const placeUninvoked = () => {
    for (const t of templateMods()) {
      if (placed.has(t.decl) || templates.hostsOf(t).length > 0) continue
      placed.add(t.decl)
      modFrom(t.decl, t.from)
    }
  }

  const read = (relPath) => {
    try {
      assertRealPathWithinBase(realBase, baseDir, relPath, host)
      if (!withinRealDir(baseDir, relPath, boundaries.get(relPath) ?? '.', { realDirs, host })) {
        unloaded.add(relPath)
        return null
      }
      // rustc rejects non-UTF-8 source and `include_str!` files: refused here, never carried with their bytes replaced.
      const kind = assets.get(relPath)
      const buf = host.readFile(join(baseDir, relPath))
      ctx.checkVendoredFile?.(relPath, buf)
      const utf8 = isUtf8(buf)
      if (!utf8 && kind !== 'include_bytes') throw new Error(`${kind === undefined ? 'Rust source' : 'include_str! file'} is not valid UTF-8: ${relPath}`)
      if (kind === undefined) return [relPath, buf.toString('utf8'), false]
      formats?.set(relPath, utf8 ? 'resource' : 'resource:base64')
      return [relPath, utf8 ? buf.toString('utf8') : buf.toString('base64'), true]
    } catch (err) {
      if (err.code === 'ENOENT') unloaded.add(relPath)
      return skipRead(RUST_SKIPPED, relPath, err)
    }
  }
  // Run again for a file whose package turned out to define a template macro: its `quote!` bodies are its own then.
  const handle = (relPath) => {
    const here = unitsOf(units, relPath)
    const items = cachedScan(sources, relPath, sources.get(relPath), buildOf(relPath, ctx, units), templates.ownIn(relPath))
    const { mods, refs, externCrates, bindings, includes, macros } = items
    templates.noteOwn(relPath, items, handle)
    // A template's `mod`s and includes wait for the files invoking it (expandTemplates).
    for (const decl of mods) if (decl.template === null) modFrom(decl, relPath)
    for (const inc of includes) includeFrom(inc, relPath)
    for (const m of macros) {
      if (m.includes.length === 0) continue
      const list = upsert(templateIncludes, m.name, () => [])
      for (const inc of m.includes) if (!list.some((x) => x.kind === inc.kind && x.path === inc.path && x.base === inc.base)) list.push(inc)
    }
    templates.note(relPath, items)
    // A reference to an in-tree crate pulls its root in, a crate root by role whatever its name (`[lib] path`).
    const leads = new Set()
    for (const e of externCrates) if (!NON_CRATE_LEADS.has(e.name)) leads.add(e.name)
    for (const name of refs.map((r) => crateLead(r, bindings))) if (name !== null) leads.add(name)
    for (const name of leads) {
      for (const { file: lib } of ctx.crateCandidates(name, relPath, { roots: rootsOf.get(relPath) ?? null, units: here })) {
        roots.add(lib)
        queue(relPath, lib, { rust: true, within: boundaryOf(lib, ctx), as: new Set([...here].map((u) => ctx.unitOfCrate(lib, u))), crate: lib })
      }
    }
  }

  for (;;) {
    const toLoad = [...new Set(next)].filter((p) => !sources.has(p))
    if (toLoad.length === 0 && revisit.size === 0) return sources
    const reads = toLoad.map(read)
    next = []
    for (const entry of reads) {
      if (!entry) continue
      const [relPath, content, asset] = entry
      sources.set(relPath, content)
      if (!asset) handle(relPath)
    }
    for (;;) {
      expandTemplates()
      if (revisit.size === 0) break
      const again = [...revisit]
      revisit.clear()
      for (const relPath of again) handle(relPath)
    }
    if (next.length === 0) placeUninvoked()
  }
}

// A root the tree pass wants that was refused or is gone isn't asked for again.
export async function collectRustBundle(baseDir, entries, { cargo, buildScripts = false, host = diskHost }) {
  const walked = { cargo, formats: new Map(), sources: new Map(), units: new Map(), crateRoots: new Map(), unloaded: new Set(), host }
  const { formats, sources, units, unloaded } = walked
  const roots = new Set(entries)
  const walk = async (wave) => {
    await collectRustFilesFromDisk(baseDir, wave, walked)
    if (!buildScripts) return
    const scripts = new Set()
    for (const path of sources.keys()) {
      const script = formats.has(path) ? null : cargo.buildScriptOf(path)
      if (script === null) continue
      const as = new Set([...unitsOf(units, path)].map((u) => cargo.buildScriptUnit(u)))
      if (addTo(units, script, as)) scripts.add(script)
    }
    if (scripts.size === 0) return
    for (const s of scripts) roots.add(s)
    await walk([...scripts])
  }
  await walk(entries)
  const complete = async () => {
    const tree = buildRustTree(sources, { roots: [...roots], baseDir, cargo, formats, units })
    const wanted = tree.wantedRoots.filter((r) => !unloaded.has(r) && addTo(units, r, tree.wantedUnits.get(r)))
    if (wanted.length === 0) return tree
    for (const r of wanted) roots.add(r)
    await walk(wanted)
    return complete()
  }
  return { sources, formats, tree: await complete() }
}
