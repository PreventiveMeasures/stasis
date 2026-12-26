import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

// Every entry under `dir`, by its path from there, sorted: 'directory', a symlink's target, or a file's bytes and mode.
export function snapshot(dir, prefix = '') {
  const out = {}
  for (const name of readdirSync(dir).toSorted()) {
    const [abs, rel] = [join(dir, name), prefix + name]
    const stats = lstatSync(abs)
    if (stats.isSymbolicLink()) out[rel] = { symlink: readlinkSync(abs) }
    else if (stats.isDirectory()) Object.assign(out, { [rel]: 'directory' }, snapshot(abs, `${rel}/`))
    else out[rel] = { mode: (stats.mode & 0o7777).toString(8), data: readFileSync(abs, 'base64') }
  }
  return out
}
