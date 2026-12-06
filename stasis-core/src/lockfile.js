import { assert, assertScope, isPlainObject, mapFiles, mergedParts, moduleFileKeys, normalizeRepo, parseParts, serializedParts } from './artifact-util.js'

const VERSION = 0

const LOCKFILE = { what: 'lockfile', regenerate: 'lockfile (lock=replace)', metadata: ['directory', 'integrity', 'patch', 'vendored'] }

export class Lockfile {
  static VERSION = VERSION

  version = VERSION

  // Only `stasis github-bundle` writes one; a merge, or a lockfile of a bundle, carries none.
  #repo
  get repo() {
    return this.#repo
  }
  set repo(repo) {
    this.#repo = normalizeRepo(repo, 'lockfile repo')
  }

  constructor({ config = { scope: 'full' }, entries, entryOptions, modules, imports, formats, executable, repo } = {}) {
    assertScope(config.scope, 'lockfile')
    this.config = config
    this.repo = repo
    this.entries = entries ?? new Set()
    this.entryOptions = entryOptions ?? new Map()
    this.modules = modules ?? new Map()
    // null only on an in-memory construct.
    this.imports = imports ?? null
    this.formats = formats ?? null
    this.executable = executable ?? new Set() // files only, never a `directory`
  }

  // Imports and formats carry across, else a frozen run would skip those cross-checks.
  static fromBundle(bundle, integrityOf) {
    const modules = mapFiles(bundle.modules, integrityOf)
    return new Lockfile({ config: bundle.config, entries: bundle.entries, entryOptions: bundle.entryOptions, modules, imports: bundle.imports, formats: bundle.formats, executable: bundle.executable })
  }

  static parse(text) {
    const json = JSON.parse(text)
    assert(json.version === VERSION)
    assertScope(json.config?.scope, 'lockfile')
    assert(json.imports !== undefined && json.formats !== undefined, 'lockfile must attest imports and formats')
    const full = json.config.scope === 'full'
    assert(!!json.entries === full)
    assert(!!json.sources === full)
    assert(isPlainObject(json.modules), 'lockfile: modules must be an object')
    return new Lockfile({ ...parseParts(json, LOCKFILE), repo: json.repo })
  }

  serialize() {
    const { entries, entryOptions, sources, modules, imports, formats, executable } = serializedParts(this, LOCKFILE)
    const store = { version: this.version, config: this.config, repo: this.repo, entries, entryOptions, sources, modules, imports, formats, executable }
    return JSON.stringify(store, undefined, 2) + '\n'
  }

  merge(other, label = 'lockfile merge', options) {
    return new Lockfile(mergedParts(this, other, label, options))
  }

  // merge lets `other`'s execute bit win.
  mergeAgreeing(other, label = 'lockfile merge', options) {
    const merged = this.merge(other, label, options)
    const recorded = moduleFileKeys(this.modules, { scope: this.config.scope })
    for (const file of moduleFileKeys(other.modules, { scope: other.config.scope })) {
      if (recorded.has(file) && this.executable.has(file) !== other.executable.has(file)) throw new Error(`${label}: ${file}'s execute bit differs`)
    }
    return merged
  }
}
