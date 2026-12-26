import { parseLeadingOptions } from '@exodus/stasis-core/util'
import { BUNDLE_FLAGS, bundlePlan, readConfigEntries } from '../stasis/src/cmd/bundle-options.js'
import { bundleCommand } from '../stasis/src/cmd/bundle.js'
import { writeTree } from './files.helper.js'
import { captureWarningsAsync } from './warnings.helper.js'

// Fixtures and readers the `stasis bundle` tests share: bundle-cmd.test.js, and bundle-<language or option>.test.js.

// `files` written in `tmp` as the package `pkg`, a workspace root of its own.
export const jsProject = (tmp, files, pkg = { name: 'fail-closed', version: '0.0.0', type: 'module' }) => writeTree(tmp, { 'package.json': pkg, 'pnpm-workspace.yaml': '', ...files })

// A binary PNG (0x89 high byte -> not UTF-8) plus a UTF-8 SVG.
export const writeAssets = (tmp) => writeTree(tmp, {
  'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
})

// What `parent` imports as `spec`: its target, or { platform: target } where platforms diverge.
export const importTarget = (bundle, parent, spec) => {
  const target = bundle.imports.get('*').get(parent).get(spec)
  return target instanceof Map ? Object.fromEntries(target) : target
}

// The paths a bundle carries, sorted.
export const pathsOf = (bundle) => [...bundle.sources.keys()].toSorted()

// The packages a bundle's files are in, { directory: [name, version, ecosystem, their files] }.
export const packagesOf = (bundle) => Object.fromEntries([...bundle.modules].map(([dir, { name, version, ecosystem, files }]) => [dir, [name, version, ecosystem, Object.keys(files).toSorted()]]))

// `bundle` carries the files of `graph` alone, { file: { specifier: target } }, each of the language `format`, and those
// edges.
export const assertGraph = (t, bundle, format, graph) => {
  const { formats, imports } = JSON.parse(bundle.serialize())
  t.assert.deepStrictEqual(imports, { [format]: graph })
  t.assert.deepStrictEqual(formats, Object.fromEntries(Object.keys(graph).map((file) => [file, format])))
  t.assert.deepStrictEqual(pathsOf(bundle), Object.keys(graph).toSorted())
}

// What `stasis bundle ...args` would build in `cwd`, or its refusal thrown, as the CLI plans it.
export const planOf = (args, cwd) => {
  const entries = [...args]
  const values = parseLeadingOptions(entries, BUNDLE_FLAGS, { onError: (message) => { throw new Error(message) } })
  return bundlePlan({ cwd, entries, values, config: readConfigEntries(cwd) })
}

// `stasis bundle ...args` in `cwd`, run in this process -> what it warned. It patches console.warn meanwhile, so it is
// for tests that run one at a time.
export const bundleHere = async (args, cwd) => (await captureWarningsAsync(() => bundleCommand({ cwd, ...planOf(args, cwd) }))).warnings
