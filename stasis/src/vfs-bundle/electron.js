import { posix } from 'node:path'

import { isPlainObject, memoized } from '@exodus/stasis-core/util'
import { unzip } from '@preventive/archive/zip.js'
import { getElectronZip } from '@preventive/upstream/electron.js'
import { createVfs } from '@preventive/vfs'
import { settled } from './lazy.js'

// What an `electron` package's install.js writes (dist/ and path.txt), laid out with nothing run once the build reads
// it: the release's zip for the tree's platform, held to the package's checksums.json, so to the lockfile's integrity.

const OUTPUTS = ['dist', 'path.txt']
const MAC = 'Electron.app/Contents/MacOS/Electron'
// install.js's getPlatformPath(), for the platforms Electron builds for
const EXECUTABLES = { __proto__: null, mas: MAC, darwin: MAC, linux: 'electron', win32: 'electron.exe' }
// A release unpacks to under 400 MiB.
const MAX_FILES_BYTES = 2 ** 30
// extract-zip's modes under a umask of 022
const UMASKED = 0o755

// The releases for one platform, each staged once by its checksum: a Vfs mounted shares its bytes, never copies them.
export function electronReleases({ os, cpu, cache }) {
  // As @electron/get takes Node's `arm`; no sysctl is asked whether an x64 Node runs under Rosetta.
  const arch = cpu === 'arm' ? 'armv7l' : cpu
  const stage = memoized(async ({ version, expected }) => {
    const bytes = await getElectronZip(version, os, arch, expected, { cache })
    const entries = await unzip(bytes, { limit: MAX_FILES_BYTES, symlinkChains: true })
    // install.js would move it over the package's own, which a lazy tree may have read; no release since checksums.json has one.
    if (entries.some((entry) => entry.name === 'electron.d.ts')) throw new Error("its zip holds an electron.d.ts, which install.js moves over the package's own: stasis lays out none")
    const staged = createVfs()
    staged.mkdir('/dist', { mode: UMASKED })
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '__MACOSX' || entry.name.startsWith('__MACOSX/')) continue
      const path = `/dist/${entry.name}`
      staged.mkdir(posix.dirname(path), { recursive: true, mode: UMASKED })
      if (entry.type === 'directory') staged.mkdir(path, { recursive: true, mode: entry.mode & UMASKED })
      else if (entry.type === 'symlink') staged.symlink(entry.linkname, path)
      // A stored entry is a view of the zip, which it would keep alive.
      else staged.writeFile(path, entry.data.buffer === bytes.buffer ? entry.data.slice() : entry.data, { mode: entry.mode & UMASKED, adopt: true })
    }
    staged.writeFile('/path.txt', EXECUTABLES[os], { mode: 0o644 })
    return staged
  }, ({ expected }) => expected)
  return { os, name: (version) => `electron-v${version}-${os}-${arch}.zip`, stage }
}

// Mounted whole or not at all.
async function layOut(vfs, dir, releases) {
  const fail = (message, cause) => new Error(`electron: ${dir.slice(1)}: ${message}`, { cause })
  const json = (file) => {
    try {
      return JSON.parse(vfs.readText(`${dir}/${file}`))
    } catch (cause) {
      throw fail(`${file}: ${cause.message}`, cause)
    }
  }
  const { version } = json('package.json')
  const names = vfs.readdir(dir)
  const there = OUTPUTS.find((name) => names.includes(name))
  if (there !== undefined) throw fail(`holds ${there} already, which its install.js writes`)
  if (EXECUTABLES[releases.os] === undefined) throw fail(`Electron builds are not available on platform: ${releases.os}`)
  const name = releases.name(version)
  if (!names.includes('checksums.json')) throw fail(`electron@${version} ships no checksums.json to hold ${name} to (Electron 15 and later do), and stasis takes no sum from the release itself`)
  const checksums = json('checksums.json')
  const expected = isPlainObject(checksums) && Object.hasOwn(checksums, name) ? checksums[name] : undefined
  if (typeof expected !== 'string') throw fail(`its checksums.json gives no sha256 of ${name}`)
  vfs.mount(await releases.stage({ version, expected }).catch((cause) => {
    throw fail(cause.message, cause)
  }), dir)
}

const under = (path, at) => path.startsWith(at) && (path.length === at.length || path[at.length] === '/')

// `asking` names the Electron a read (or a listing of its directory) is of, marking it wanted; `install` lays out those
// asked for and wanted, then `cleaned` (a .yarnclean, which yarn runs after scripts). Undefined where the tree has none.
export function electronInstalls({ vfs, installed }, { releases, cleaned = () => {} }) {
  const pending = new Map(installed.filter((pkg) => pkg.name === 'electron').map(({ path }) => [`/${path}`, { outputs: OUTPUTS.map((name) => `/${path}/${name}`), wanted: false }]))
  if (pending.size === 0) return undefined
  return {
    asking(path, listing) {
      const found = pending.entries().find(([dir, { outputs }]) => (listing && path === dir) || outputs.some((at) => under(path, at)))
      if (found === undefined) return null
      found[1].wanted = true
      return found[0]
    },
    async install(asked) {
      const laying = [...asked].filter((dir) => pending.get(dir)?.wanted)
      await settled(laying.map(async (dir) => {
        await layOut(vfs, dir, releases)
        pending.delete(dir)
      }))
      if (laying.length > 0) cleaned()
    },
  }
}
