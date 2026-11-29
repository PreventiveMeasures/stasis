import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'
import { zip } from '@preventive/archive/zip.js'

import { buildVfsBundle, setCacheDir } from '../stasis/src/vfs-bundle.js'
import { electronInstalls, electronReleases } from '../stasis/src/vfs-bundle/electron.js'
import { json, lockfile, vfsOf } from './vfs-bundle-github.helper.js'

// The package and its zips are kept in the test's cache store, so nothing is fetched but where fetch is mocked.

/* eslint-disable no-await-in-loop -- each case waits on its own build, in order */

// Away from any real @electron/get cache.
process.env.HOME = await mkdtemp(join(tmpdir(), 'stasis-electron-home-'))
delete process.env.XDG_CACHE_HOME
delete process.env.electron_config_cache

const encoder = new TextEncoder()
const VERSION = '45.5.0'
const ZIP_NAME = `electron-v${VERSION}-linux-x64.zip`
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const zipKey = (name) => `electron/zips ${name.slice(0, -'.zip'.length)}`

// As Electron's Linux zip: no directory entries, Unix modes.
const ZIP_FILES = { 'electron': ['#!electron\n', 0o755], 'version': [VERSION, 0o644], 'resources/default_app.asar': ['asar\n', 0o644], 'locales/en-US.pak': ['pak\n', 0o644] }
const ZIP = await zip(Object.entries(ZIP_FILES).map(([name, [text, mode]]) => ({ name, data: encoder.encode(text), mode })))

// The package as Electron publishes it, with checksums.json `sums` (none where null).
async function published(sums = { [ZIP_NAME]: sha256(ZIP), [`electron-v${VERSION}-win32-x64.zip`]: 'f'.repeat(64) }) {
  const files = {
    'package.json': json({ name: 'electron', version: VERSION, main: 'index.js' }),
    'index.js': "const fs = require('fs')\nconst path = require('path')\nmodule.exports = path.join(__dirname, 'dist', fs.readFileSync(path.join(__dirname, 'path.txt'), 'utf-8'))\n",
    'install.js': '#!/usr/bin/env node\n',
    ...(sums === null ? {} : { 'checksums.json': json(sums) }),
  }
  const tarball = await compress(pack(Object.entries(files).map(([path, text]) => ({ name: `package/${path}`, data: encoder.encode(text), mode: 0o644 }))), 'gzip')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  return { tarball, integrity, document: { name: 'electron', version: VERSION, dist: { tarball: `https://registry.npmjs.org/electron/-/electron-${VERSION}.tgz`, integrity } } }
}
const PUBLISHED = await published()

// A store holding the package and `zips` by file name, which records what it is asked.
function store({ pkg = PUBLISHED, zips = { [ZIP_NAME]: ZIP } } = {}) {
  const calls = []
  const written = new Map()
  const kept = new Map([[`npm/tarballs electron@${VERSION}`, pkg.tarball], [`npm/versions electron@${VERSION}`, pkg.document], ...Object.entries(zips).map(([name, bytes]) => [zipKey(name), bytes])])
  return {
    calls,
    written,
    async read(type, key) {
      calls.push(`${type} ${key}`)
      return kept.get(`${type} ${key}`)
    },
    async write(type, key, value) {
      written.set(`${type} ${key}`, value)
    },
  }
}
const askedZip = ({ calls }) => calls.filter((call) => call.startsWith('electron/zips ')).length
const noFetch = (t) => t.mock.method(globalThis, 'fetch', async () => {
  throw new Error('fetched')
})

const pnpmLock = ({ integrity }) => [
  "lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '',
  'importers:', '', '  .:', '    dependencies:', '      electron:', `        specifier: ${VERSION}`, `        version: ${VERSION}`, '',
  'packages:', '', `  electron@${VERSION}:`, `    resolution: {integrity: ${integrity}}`, '',
  'snapshots:', '', `  electron@${VERSION}: {}`, '',
].join('\n')
const npmLock = ({ integrity }) => `${JSON.stringify({ name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
  '': { name: 'p', version: '1.0.0', dependencies: { electron: VERSION } },
  'node_modules/electron': { version: VERSION, resolved: `https://registry.npmjs.org/electron/-/electron-${VERSION}.tgz`, integrity },
} }, null, 2)}\n`

const projectFiles = (packageManager, { pkg = PUBLISHED, config } = {}) => ({
  'package.json': json({ name: 'p', version: '1.0.0', dependencies: { electron: VERSION } }),
  ...(packageManager === 'pnpm' ? { 'pnpm-lock.yaml': pnpmLock(pkg) } : { 'package-lock.json': npmLock(pkg) }),
  'src/main.js': "require('electron')\n",
  ...(config === null ? {} : { 'stasis.config.json': json(config) }),
})
const SHIPS = { extra: ['node_modules/electron/path.txt', 'node_modules/electron/dist'], resources: ['txt', 'asar', 'pak', 'electron', 'version'] }
const build = (packageManager, { pkg = PUBLISHED, cache = store({ pkg }), config = SHIPS, ...options } = {}) => buildVfsBundle({ vfs: vfsOf(projectFiles(packageManager, { pkg, config })), packageManager, entries: ['src/main.js'], os: 'linux', cpu: 'x64', cache, ...options })

const DIRS = { pnpm: `node_modules/.pnpm/electron@${VERSION}/node_modules/electron`, npm: 'node_modules/electron' }
// `extra` names files through pnpm's link, and the bundle keeps them so.
const NAMED = 'node_modules/electron'
const text = (bundle, path) => {
  const bytes = bundle.sources.get(path)
  return typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes)
}

for (const packageManager of ['pnpm', 'npm']) {
  const dir = DIRS[packageManager]
  test(`${packageManager}: what Electron's install.js writes is laid out where the build reads it, lazily or not, as the full tree has it`, async (t) => {
    const lazily = store()
    const lazy = await build(packageManager, { cache: lazily })
    const { bundle } = lazy
    t.assert.equal(text(bundle, `${NAMED}/path.txt`), 'electron')
    for (const [name, [contents]] of Object.entries(ZIP_FILES)) t.assert.equal(text(bundle, `${NAMED}/dist/${name}`), contents, name)
    t.assert.ok(bundle.executable.has(`${NAMED}/dist/electron`))
    t.assert.ok(!bundle.executable.has(`${NAMED}/dist/version`))
    t.assert.ok(bundle.sources.has(`${dir}/index.js`))
    const fully = store()
    const full = await build(packageManager, { cache: fully, lazy: false })
    t.assert.deepStrictEqual(full.bundle.serializedBytes(), bundle.serializedBytes())
    t.assert.equal(full.lockfile.serialize(), lazy.lockfile.serialize())
    t.assert.deepStrictEqual([askedZip(lazily), askedZip(fully)], [1, 1])
  })

  test(`${packageManager}: Electron's zip is never fetched where the build reads nothing its install.js writes, lazily or not`, async (t) => {
    noFetch(t)
    for (const lazy of [undefined, false]) {
      const cache = store({ zips: {} })
      const { bundle } = await build(packageManager, { cache, lazy, config: null })
      t.assert.ok(bundle.sources.has(`${dir}/index.js`))
      t.assert.equal(askedZip(cache), 0, `lazy: ${lazy}`)
    }
  })
}

test('A listing of the package holds what install.js writes, asked for once listed', async (t) => {
  const { bundle } = await build('npm', { config: { extra: ['node_modules/electron'], resources: SHIPS.resources } })
  t.assert.equal(text(bundle, 'node_modules/electron/path.txt'), 'electron')
  t.assert.ok(bundle.sources.has('node_modules/electron/dist/resources/default_app.asar'))
  t.assert.ok(bundle.sources.has('node_modules/electron/install.js'))
})

test("A zip that isn't the one checksums.json names is refused, from the store or the download alike", async (t) => {
  const other = await zip([{ name: 'electron', data: encoder.encode('not electron\n'), mode: 0o755 }])
  await t.assert.rejects(build('pnpm', { cache: store({ zips: { [ZIP_NAME]: other } }) }), new RegExp(`^Error: electron: ${DIRS.pnpm}: getElectronZip: integrity mismatch for ${ZIP_NAME.replaceAll('.', '\\.')} from the store: expected ${sha256(ZIP)}, got ${sha256(other)}$`, 'u'))
  t.mock.method(globalThis, 'fetch', async () => new Response(other))
  const cache = store({ zips: {} })
  await t.assert.rejects(build('pnpm', { cache }), /: getElectronZip: integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from https:\/\/github\.com\/electron\/electron\/releases\/download\/v45\.5\.0\/electron-v45\.5\.0-linux-x64\.zip: /u)
  t.assert.equal(cache.written.size, 0)
})

test('No zip is fetched for an Electron whose checksums.json holds none for the platform, or which ships none', async (t) => {
  noFetch(t)
  const without = await published({ [`electron-v${VERSION}-win32-x64.zip`]: 'f'.repeat(64) })
  await t.assert.rejects(build('pnpm', { pkg: without }), new RegExp(`^Error: electron: ${DIRS.pnpm}: its checksums\\.json gives no sha256 of electron-v45\\.5\\.0-linux-x64\\.zip$`, 'u'))
  await t.assert.rejects(build('pnpm', { pkg: await published(null) }), /: electron@45\.5\.0 ships no checksums\.json to hold electron-v45\.5\.0-linux-x64\.zip to \(Electron 15 and later do\), and stasis takes no sum from the release itself$/u)
  // An `arm` Node's is armv7l, as @electron/get takes it.
  await t.assert.rejects(build('pnpm', { cpu: 'arm' }), /gives no sha256 of electron-v45\.5\.0-linux-armv7l\.zip$/u)
  await t.assert.rejects(build('npm', { os: 'freebsd' }), /^Error: electron: node_modules\/electron: Electron builds are not available on platform: freebsd$/u)
  t.assert.equal(globalThis.fetch.mock.callCount(), 0)
})

test('Several lockfiles: an Electron is laid out in the tree that installs it, lazy or not', async (t) => {
  const tools = projectFiles('npm', { config: null })
  const files = {
    'package.json': json({ name: 'mono', version: '1.0.0' }),
    'pnpm-lock.yaml': lockfile('.'),
    'src/a.js': 'module.exports = 1\n',
    'tools/package.json': tools['package.json'],
    'tools/package-lock.json': tools['package-lock.json'],
    'stasis.config.json': json({ lockfiles: ['pnpm-lock.yaml', 'tools/package-lock.json'], extra: ['tools/node_modules/electron/path.txt'], resources: ['txt'] }),
  }
  for (const lazy of [undefined, false]) {
    const cache = store()
    const { bundle } = await buildVfsBundle({ vfs: vfsOf(files), entries: ['src/a.js'], os: 'linux', cpu: 'x64', cache, lazy })
    t.assert.equal(text(bundle, 'tools/node_modules/electron/path.txt'), 'electron', `lazy: ${lazy}`)
    t.assert.equal(askedZip(cache), 1)
  }
})

// --- the install alone ---

// An unpacked electron package holding checksums.json `sums`, and its installs.
function installsOf({ cache, os = 'linux', cpu = 'x64', sums = { [ZIP_NAME]: sha256(ZIP) } } = {}) {
  const vfs = vfsOf({ 'node_modules/electron/package.json': json({ name: 'electron', version: VERSION }), 'node_modules/electron/checksums.json': json(sums) })
  const installs = electronInstalls({ vfs, installed: [{ path: 'node_modules/electron', name: 'electron', version: VERSION }] }, { releases: electronReleases({ os, cpu, cache }) })
  return { vfs, installs, lay: () => installs.install(new Set([installs.asking('/node_modules/electron/path.txt', false)])) }
}
const RELEASE = `https://github.com/electron/electron/releases/download/v${VERSION}/${ZIP_NAME}`
const github = (answer = () => new Response(ZIP)) => async (url, init) => {
  if (url !== RELEASE || init?.redirect !== 'follow') throw new Error(`unexpected ${url}`)
  return answer()
}

test("macOS: a framework's links through links are laid out as the zip holds them", async (t) => {
  const F = 'Electron.app/Contents/Frameworks/Electron Framework.framework'
  // zip() refuses a link through a link, so `Resources` goes in as a file holding its target, then is marked a link in
  // its central header (the external attributes, 38 bytes in; the header is 46 bytes before the name).
  const mac = await zip([
    { name: 'Electron.app/', type: 'directory' },
    { name: 'Electron.app/Contents/MacOS/Electron', data: encoder.encode('#!electron\n'), mode: 0o755 },
    { name: `${F}/Resources`, data: encoder.encode('Versions/Current/Resources') },
    { name: `${F}/Versions/A/Resources/Info.plist`, data: encoder.encode('<plist/>\n') },
    { name: `${F}/Versions/Current`, type: 'symlink', linkname: 'A' },
  ])
  const header = Buffer.from(mac).lastIndexOf(`${F}/Resources`) - 46
  new DataView(mac.buffer, mac.byteOffset).setUint32(header + 38, 0o120777 * 0x10000, true)
  noFetch(t)
  for (const os of ['darwin', 'mas']) {
    const name = `electron-v${VERSION}-${os}-arm64.zip`
    const { vfs, lay } = installsOf({ cache: store({ zips: { [name]: mac } }), os, cpu: 'arm64', sums: { [name]: sha256(mac) } })
    await lay()
    t.assert.equal(vfs.readText('/node_modules/electron/path.txt'), 'Electron.app/Contents/MacOS/Electron')
    t.assert.equal(vfs.readText(`/node_modules/electron/dist/${F}/Resources/Info.plist`), '<plist/>\n')
    t.assert.equal(vfs.readlink(`/node_modules/electron/dist/${F}/Resources`), 'Versions/Current/Resources')
    t.assert.equal(vfs.lstat('/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron').mode & 0o777, 0o755)
  }
})

test('The zip is downloaded from the release and kept in the store; a failed download is refused', async (t) => {
  t.mock.method(globalThis, 'fetch', github())
  const cache = store({ zips: {} })
  const { vfs, installs, lay } = installsOf({ cache })
  t.assert.equal(installs.asking('/node_modules/electron/index.js', false), null)
  t.assert.equal(installs.asking('/node_modules/electron-to-chromium/index.js', false), null)
  await lay()
  t.assert.equal(globalThis.fetch.mock.callCount(), 1)
  t.assert.equal(sha256(cache.written.get(zipKey(ZIP_NAME))), sha256(ZIP))
  t.assert.equal(vfs.readText('/node_modules/electron/path.txt'), 'electron')
  t.assert.equal(vfs.lstat('/node_modules/electron/dist/electron').mode & 0o777, 0o755)
  t.assert.equal(vfs.lstat('/node_modules/electron/dist/locales').mode & 0o777, 0o755)
  t.assert.equal(installs.asking('/node_modules/electron/path.txt', false), null, 'laid out, it asks for nothing more')
  t.mock.method(globalThis, 'fetch', github(() => new Response('Not Found', { status: 404 })))
  await t.assert.rejects(installsOf({ cache: store({ zips: {} }) }).lay(), /^Error: electron: node_modules\/electron: GET https:\/\/github\.com\/electron\/electron\/releases\/download\/v45\.5\.0\/electron-v45\.5\.0-linux-x64\.zip 404: Not Found$/u)
})

test("setCacheDir's cache keeps the zip, read back with no request, and a copy there that doesn't match is refused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'stasis-electron-'))
  t.after(async () => {
    setCacheDir(false)
    await rm(root, { recursive: true, force: true })
  })
  setCacheDir(root)
  const file = join(root, 'electron', 'zips', ZIP_NAME)
  t.mock.method(globalThis, 'fetch', github())
  await installsOf().lay()
  t.assert.equal(sha256(await readFile(file)), sha256(ZIP))
  await installsOf().lay()
  t.assert.equal(globalThis.fetch.mock.callCount(), 1, 'read from the cache')
  await writeFile(file, 'corrupt')
  await t.assert.rejects(installsOf().lay(), /: getElectronZip: integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from the cache: /u)
})
