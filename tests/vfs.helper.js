import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'

import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'
import { Vfs } from '../stasis/src/vfs-bundle.js'

export const json = (value) => `${JSON.stringify(value)}\n`

// `files` (a path from `/` -> its text or bytes, `{ symlink }` a link to that target, or any other object as JSON)
// written into `vfs`, with their directories. One that is undefined is left out. -> vfs
export const writeVfs = (vfs, files) => {
  for (const [rel, content] of Object.entries(files)) {
    if (content === undefined) continue
    const path = posix.join('/', rel)
    vfs.mkdir(posix.dirname(path), { recursive: true })
    if (typeof content === 'string' || ArrayBuffer.isView(content)) vfs.writeFile(path, content)
    else if (content.symlink === undefined) vfs.writeFile(path, json(content))
    else vfs.symlink(content.symlink, path)
  }
  return vfs
}
export const vfsOf = (files) => writeVfs(new Vfs(), files)

// `files` moved under the directory `dir`.
export const under = (dir, files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [`${dir}/${path}`, text]))

// What the directory `dir` holds, on disk or in a Vfs: a path from it -> 'directory', or a file's mode and bytes.
export function listDisk(dir, rel = '') {
  const out = {}
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = posix.join(rel, entry.name)
    if (entry.isDirectory()) Object.assign(out, { [path]: 'directory' }, listDisk(dir, path))
    else out[path] = { mode: statSync(join(dir, path)).mode & 0o777, data: readFileSync(join(dir, path)).toString('base64') }
  }
  return out
}
export function listVfs(vfs, dir, rel = '') {
  const out = {}
  for (const name of vfs.readdir(posix.join(dir, rel))) {
    const path = posix.join(rel, name)
    const node = vfs.lstat(posix.join(dir, path))
    if (node.type === 'directory') Object.assign(out, { [path]: 'directory' }, listVfs(vfs, dir, path))
    else out[path] = { mode: node.mode, data: Buffer.from(vfs.readFile(posix.join(dir, path))).toString('base64') }
  }
  return out
}

// The lines a pnpm-lock.yaml starts with.
export const PNPM_LOCK_HEAD = ["lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '']
// A pnpm-lock.yaml of `importers` by id, each locking nothing.
export const lockfile = (...importers) => [...PNPM_LOCK_HEAD, 'importers:', '', ...importers.map((id) => `  ${id}: {}`), ''].join('\n')

// The npm package `name` as published at `version` with `files`, and `manifest` in its package.json: its tarball, as npm
// packs one, and the registry's document of it, with `about` (gitHead, repository) in it.
export async function publishNpm(name, files, { version = '1.0.0', manifest = {}, about = {} } = {}) {
  const all = { 'package.json': json({ name, version, ...manifest }), ...files }
  const tarball = await compress(pack(Object.entries(all).map(([path, text]) => ({ name: `package/${path}`, data: new TextEncoder().encode(text), mode: 0o644 }))), 'gzip')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  const url = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
  return { name, version, tarball, integrity, url, document: { name, version, dist: { tarball: url, integrity }, ...about } }
}

// A cache store holding `packages` (publishNpm()'s) and `extra` (a `<type> <key>` -> its value), so that nothing is
// fetched. `calls` records what it is asked to read, and `written` holds what it is asked to write.
export function npmStore(packages, extra = {}) {
  const kept = new Map([
    ...packages.flatMap(({ name, version, tarball, document }) => [[`npm/tarballs ${name}@${version}`, tarball], [`npm/versions ${name}@${version}`, document]]),
    ...Object.entries(extra),
  ])
  const calls = []
  const written = new Map()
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
// The packages whose tarball npmStore() was asked for, as `<name>@<version>`.
export const tarballsAsked = ({ calls }) => calls.filter((call) => call.startsWith('npm/tarballs ')).map((call) => call.slice('npm/tarballs '.length)).toSorted()
