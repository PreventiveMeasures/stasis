// --flow: Flow types stripped as Metro's Babel strips them, by flow-remove-types (stasis's dependency, not the project's).
import { createRequire } from 'node:module'
import { splitNodeModulesPath, toPosix } from '@exodus/stasis-core/util'

const require = createRequire(import.meta.url)

// The JS family alone: flow-remove-types would corrupt TS-only constructs. It preserves JSX.
export const FLOW_EXTS = new Set(['.js', '.cjs', '.mjs', '.jsx'])

// Anywhere in the file, as React Native's Babel preset finds it (/@flow/), to parse the file as Flow throughout.
export const hasFlowPragma = (source) => source.includes('@flow')

// In a `@noflow` file, flow-remove-types reads syntax both Flow and JS can read (`f<T>(x)`) as JS (`flow: 'detect'`).
const NOFLOW = '\n/* @noflow */'
const NOFLOW_STRIPPED = `\n/* ${' '.repeat('@noflow'.length)} */`

let flowRemoveTypes
let hermesParser
let generate

// Offsets kept. A file not marked `@flow` is stripped as `@noflow`, marked so past its end; Flow code (`enum`s) stays.
function stripFlowTypes(source, removeEmptyImports) {
  flowRemoveTypes ??= require('flow-remove-types')
  if (hasFlowPragma(source)) return flowRemoveTypes(source, { all: true, removeEmptyImports }).toString()
  if (source.includes('@noflow')) return flowRemoveTypes(source, { removeEmptyImports }).toString()
  const stripped = flowRemoveTypes(source + NOFLOW, { removeEmptyImports }).toString()
  if (!stripped.endsWith(NOFLOW_STRIPPED)) throw new Error('flow-remove-types left the @noflow comment stasis appended')
  return stripped.slice(0, -NOFLOW_STRIPPED.length)
}

// A file of the package installed as `react-native`, not of one nested in it.
export const inReactNative = (path) => splitNodeModulesPath(toPosix(path))?.name === 'react-native'

// Lowered as Metro's Babel lowers it, types kept; an `enum` then requires `flow-enums-runtime`.
function lowerFlowSyntax(source) {
  hermesParser ??= require('hermes-parser')
  generate ??= require('@babel/generator').default
  const flow = hasFlowPragma(source)
  const ast = hermesParser.parse(source, {
    babel: true,
    flow: flow ? 'all' : 'detect',
    sourceType: 'unambiguous',
    transformOptions: { TransformEnumSyntax: { enable: true } },
  })
  // `comments: false` drops the `@flow` mark the strip reads.
  return (flow ? '/* @flow */' : '') + generate(ast, { comments: false, retainLines: true }).code
}

// A react-native file the plain strip doesn't parse is retried with its Flow code lowered first (`source`). Neither
// parsing: `parsed` null, with any `error` thrown.
export function stripFlow(text, path, parse, { removeEmptyImports = false } = {}) {
  const read = (lower) => {
    try {
      const source = lower ? lowerFlowSyntax(text) : text
      const stripped = stripFlowTypes(source, removeEmptyImports)
      return { parsed: parse(stripped) || null, source, stripped }
    } catch (error) {
      return { parsed: null, error }
    }
  }
  const plain = read(false)
  if (plain.parsed !== null || !inReactNative(path)) return plain
  const lowered = read(true)
  return lowered.parsed !== null ? lowered : { ...plain, error: lowered.error ?? plain.error }
}
