import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { compressBundle } from '@exodus/stasis-core/brotli'
import { BUNDLE_FORMATS, CONFIG_FILE, defaultBundleName, formatOf, isGzip, isTgzName, misnamedTgz } from '@exodus/stasis-core/util'

export function writeFile(abs, data) {
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, data)
}

// `target` from `cwd`, or `-` for stdout: a .stasis.tgz's name gzip's bytes alone, and gzip's that name alone. -> where
// it went, for the summary
export function writeOutput(cwd, target, data) {
  if (target !== '-' && isTgzName(target) !== isGzip(data)) throw new Error(isTgzName(target) ? `${target}: only a .stasis.tgz may have this name` : misnamedTgz(target))
  if (target === '-') {
    process.stdout.write(data)
    return '<stdout>'
  }
  writeFile(resolve(cwd, target), data)
  return target
}

// `N package(s)`: the non-empty buckets of `modules`, the "." workspace bucket one of them.
function packagesLabel(modules) {
  const packages = [...modules.values()].filter((m) => Object.keys(m.files).length > 0).length
  return `${packages} package${packages === 1 ? '' : 's'}`
}

export function unpackedSummary({ unpacked, installed, dependencies, files, bytes, tarballs }) {
  const fetched = typeof tarballs === 'number' ? `, ${tarballs} tarball${tarballs === 1 ? '' : 's'} fetched` : ''
  return `[stasis] Unpacked ${unpacked} of ${installed ?? dependencies} packages: ${files} files, ${(bytes / 2 ** 20).toFixed(1)} MiB${fetched}`
}

// What a command did, said of its `count` files in `modules`, `from` where they lie: the lockfile it was `held` to,
// and the bundle it wrote to `dest` (`added` files to the one there), else the lockfile it wrote to (`locked`).
export function summarize(count, modules, from, { held, dest, added, locked }) {
  const said = (verb, to) => console.warn(`[stasis] ${verb} ${count} files in ${packagesLabel(modules)} from ${from} to ${to}`)
  if (held !== undefined) said('Held', held)
  if (added !== undefined) console.warn(`[stasis] Added ${added} file${added === 1 ? '' : 's'} (${count} total in ${packagesLabel(modules)}) from ${from} to ${dest}`)
  else if (dest !== undefined) said('Bundled', dest)
  else if (locked !== undefined) said('Locked', locked)
}

// The format a bundle is written in: `format` (--format, br or tgz), else `configured` (stasis.config.json's format, or
// whichever `configuredBy` names), else its `output`'s name's (a .stasis.tgz's tgz), else that of the bundle a run at
// the root reads: `bundleFile`'s (stasis.config.json's), else the one `exists(name)` finds there, where given
// (defaultBundleName's), else br. Refused, its message `prefix`ed, where
// any two disagree, a tgz is to be compressed with brotli, or --lockfile-only (`lockfileOnly`) is given with an option
// of the bundle's or an empty --lockfile (a lockfile left out is named by the command); `brotliQuality` counts as
// given, parsed or not.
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

// A .stasis.tgz of `bundle`, parse.js's (and @preventive/archive's) imported for a tgz alone.
export const stasisTgzOf = async (bundle) => (await import('../parse.js')).writeStasisTgz(bundle)

// The bytes of `bundle`'s file in `format`, as the commands write it: a .stasis.tgz's (`tgz`), else a stasis.code.br's
// (`br`), brotli'd at `brotliQuality`.
export async function bundleFileBytes(bundle, format = 'br', { brotliQuality } = {}) {
  if (!BUNDLE_FORMATS.has(format)) throw new RangeError(`bundleFileBytes: format must be br or tgz (got ${JSON.stringify(format)})`)
  if (format === 'tgz' && brotliQuality !== undefined) throw new Error("bundleFileBytes: brotliQuality doesn't apply to a .stasis.tgz")
  return format === 'tgz' ? stasisTgzOf(bundle) : compressBundle(bundle, brotliQuality)
}
