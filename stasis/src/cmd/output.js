import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { compressBundle } from '@exodus/stasis-core/brotli'
import { BUNDLE_FORMATS, CONFIG_FILE, defaultBundleName, formatOf, isGzip, isTgzName, misnamedTgz } from '@exodus/stasis-core/util'

export function writeFile(abs, data) {
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, data)
}

export function writeOutput(cwd, target, data) {
  if (target !== '-' && isTgzName(target) !== isGzip(data)) throw new Error(isTgzName(target) ? `${target}: only a .stasis.tgz may have this name` : misnamedTgz(target))
  if (target === '-') {
    process.stdout.write(data)
    return '<stdout>'
  }
  writeFile(resolve(cwd, target), data)
  return target
}

// The "." workspace bucket counts as one.
function packagesLabel(modules) {
  const packages = [...modules.values()].filter((m) => Object.keys(m.files).length > 0).length
  return `${packages} package${packages === 1 ? '' : 's'}`
}

export function unpackedSummary({ unpacked, installed, dependencies, vendored, files, bytes, tarballs }) {
  const fetched = typeof tarballs === 'number' ? `, ${tarballs} tarball${tarballs === 1 ? '' : 's'} fetched` : ''
  return `[stasis] Unpacked ${unpacked} of ${installed ?? dependencies ?? vendored} packages: ${files} files, ${(bytes / 2 ** 20).toFixed(1)} MiB${fetched}`
}

export function summarize(count, modules, from, { held, dest, added, locked }) {
  const said = (verb, to) => console.warn(`[stasis] ${verb} ${count} files in ${packagesLabel(modules)} from ${from} to ${to}`)
  if (held !== undefined) said('Held', held)
  if (added !== undefined) console.warn(`[stasis] Added ${added} file${added === 1 ? '' : 's'} (${count} total in ${packagesLabel(modules)}) from ${from} to ${dest}`)
  else if (dest !== undefined) said('Bundled', dest)
  else if (locked !== undefined) said('Locked', locked)
}

// Asked for nowhere, it is that of the bundle a run at the root reads. `brotliQuality` counts as given, parsed or not.
export function bundleFormat(prefix, { lockfileOnly, lockfile, output, add = false, brotliQuality, format, configured, configuredBy = `${CONFIG_FILE}'s format`, bundleFile, exists }) {
  const refusal = lockfileOnly && [
    [lockfile === '', "--lockfile can't be empty: give a path, or leave it out for the default name"],
    [output !== undefined, "--lockfile-only can't be combined with --output (no bundle is written)"],
    [add, "--lockfile-only can't be combined with --add (no bundle is merged into)"],
    [brotliQuality !== undefined, "--lockfile-only can't be combined with --brotli-quality (no bundle is compressed)"],
    [format !== undefined, "--lockfile-only can't be combined with --format (no bundle is written)"],
  ].find(([refused]) => refused)
  if (refusal) throw new Error(`${prefix}${refusal[1]}`)
  for (const [value, what] of [[format, '--format'], [configured, configuredBy]]) {
    if (value !== undefined && !BUNDLE_FORMATS.has(value)) throw new Error(`${prefix}${what} must be br or tgz (got '${value}')`)
  }
  if (format !== undefined && configured !== undefined && format !== configured) throw new Error(`${prefix}--format=${format}, but ${configuredBy} is ${configured}`)
  const asked = format ?? configured
  const what = format !== undefined ? `--format=${format}` : `${configuredBy} is ${configured}`
  const named = output === undefined || output === '-' ? undefined : formatOf(output)
  if (asked === 'tgz' && named === 'br') throw new Error(`${prefix}${what}, but --output=${output} isn't a .stasis.tgz`)
  if (asked === 'br' && named === 'tgz') throw new Error(`${prefix}${what}, but --output=${output} is a .stasis.tgz`)
  const found = output !== undefined || asked !== undefined ? undefined : bundleFile !== undefined ? formatOf(bundleFile) : exists && formatOf(defaultBundleName(undefined, exists))
  const resolved = asked ?? named ?? found ?? 'br'
  if (resolved === 'tgz' && brotliQuality !== undefined) throw new Error(`${prefix}--brotli-quality doesn't apply to a .stasis.tgz`)
  return resolved
}

// parse.js (and @preventive/archive) imported for a tgz alone.
export const stasisTgzOf = async (bundle) => (await import('../parse.js')).writeStasisTgz(bundle)

export async function bundleFileBytes(bundle, format = 'br', { brotliQuality } = {}) {
  if (!BUNDLE_FORMATS.has(format)) throw new RangeError(`bundleFileBytes: format must be br or tgz (got ${JSON.stringify(format)})`)
  if (format === 'tgz' && brotliQuality !== undefined) throw new Error("bundleFileBytes: brotliQuality doesn't apply to a .stasis.tgz")
  return format === 'tgz' ? stasisTgzOf(bundle) : compressBundle(bundle, brotliQuality)
}
