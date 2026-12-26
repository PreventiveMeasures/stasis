import { writeTree } from './files.helper.js'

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
