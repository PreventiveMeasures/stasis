# `stasis bundle`

`stasis bundle` builds a `stasis.code.br` from the entries' import graph
without executing anything: the static counterpart of
`stasis run --bundle=add`, for code that can't or shouldn't be run (a React
Native app, a library's entry points).

```sh
stasis bundle [--deptree] [--scope=(node_modules|full)] [--conditions=cond1,cond2] [--mainFields=field1,field2|--vite] [--jsx] [--flow] [--typescript [--tsconfig=path/to/tsconfig.json]] [--resources=ext,ext] [--define=K=V ...] [--package-json] [--next] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.(js|ts|jsx|tsx|css|mdx) ...
stasis bundle [--deptree] --metro [--metro-resolver] [--babel|--babel-aliases=path/to/aliases.json] --platforms=ios,android [--platforms=web] [--typescript [--tsconfig=path/to/tsconfig.json]] [--resources=ext,ext] [--define=K=V ...] [--package-json] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.(js|ts|jsx|tsx|css) ...
stasis bundle [--deptree] [--babel] [--metro-resolver] [--flow] [--cargo] [--cargo-target=(triple|host)] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] [entry ...]   # the entries' options from stasis.config.json
```

For Solidity, PHP, Bash, Rust and TEAL, see [Other languages](#other-languages).

| Flag | Meaning |
| - | - |
| `--output` / `-o` | Where to write, see [Output](#output). `-` streams to stdout. |
| `--add` | Merge the fresh build into the bundle already at `--output` instead of replacing it. Not with `--output=-`. |
| `--format=(br\|tgz)` | Write a `stasis.code.br` (`br`) or a [`.stasis.tgz`](file-formats.md#stasistgz) (`tgz`). Default: the config's `format` (or `EXODUS_STASIS_FORMAT`), else `tgz` for an `--output` named `stasis.tgz` or `<name>.stasis.tgz`, else that of the config's `bundleFile` or the root's bundle, else `br` (see [Output](#output)). Refused if it disagrees with the config's `format`, `EXODUS_STASIS_FORMAT` or the `--output` name, or with `--brotli-quality` for a tgz. |
| `--deptree` | Lay out the dependencies from the lockfile, with nothing installed, see [Dependencies from the lockfile](#dependencies-from-the-lockfile---deptree). JS, Solidity and Rust. |
| `--lockfile=path` | Also write a `stasis.lock.json` attesting every bundled file, see [Companion lockfile](#companion-lockfile---lockfile). |
| `--lockfile-only` | Write only the lockfile, see [Companion lockfile](#companion-lockfile---lockfile). Not with `--output`, `--add`, `--format` or `--brotli-quality`. |
| `--scope` | `full` (default) or `node_modules`, as for `stasis run`. `--mainFields`/`--vite`/`--metro` are always full scope and refuse any other, given here or by the cwd's [`stasis.config.json`](file-formats.md#stasisconfigjson) (which `--scope=full` overrides). |
| `--conditions=a,b` | Extra `exports`/`imports` resolution conditions, see [Conditions](#conditions). |
| `--mainFields=a,b` | Legacy package entry fields to honor, in order (`react-native,browser,main`), see [Resolution](#resolution). |
| `--vite` | Resolve as `vite build`'s client build does: Vite's conditions and `mainFields`, see [Vite](#vite---vite). Not with `--mainFields`, `--metro`, `--next` or `--scope=node_modules`. |
| `--metro --platforms=ios,android` | Resolve as Metro does and build as its release build does, see [Metro](#metro---metro). |
| `--metro-resolver` | With `--metro`: resolve through the project's own `metro-resolver` instead of the built-in approximation. |
| `--babel` | With `--metro`: resolve through the import aliases of the project's `babel.config.*` (`babel-plugin-module-resolver`). See [Metro](#metro---metro). |
| `--babel-aliases=path.json` | With `--metro`: resolve through import aliases listed in a JSON file of the project, without running anything. See [Metro](#metro---metro). |
| `--jsx` | Parse JSX in `.js`/`.cjs`/`.mjs` files, see [JSX and Flow](#jsx-and-flow). |
| `--flow` | Strip Flow types, see [JSX and Flow](#jsx-and-flow). |
| `--typescript` | Resolve TypeScript sources the way tsc does, see [TypeScript](#typescript---typescript). |
| `--tsconfig=path` | With `--typescript`: the tsconfig whose `compilerOptions.paths` aliases apply. |
| `--resources=png,svg` | Carry reached non-code files as resources instead of failing on them; replaces `stasis.config.json`'s `resources`. See [Resources and manifests](#resources-and-manifests). |
| `--define=K=V` | A global's value in the build (`__DEV__=false`); repeatable. See [Defines](#defines---define). |
| `--package-json` | Also bundle each bundled module's `package.json`, see [Resources and manifests](#resources-and-manifests). |
| `--next` | With a `next.config.*` entry: also carry what `next build` and `next start` read besides the app's imports (Next, its per-platform builds, its configs, what Turbopack resolves of the app), see [Next.js toolchain](#nextjs-toolchain---next). Not with `--metro`, `--mainFields`, `--vite` or `--scope=node_modules`. |
| `--brotli-quality=0..11` | Compression level, default `6`. |

`stasis.config.json` also sets:

- [`extra`](file-formats.md#stasisconfigjson): files the graph never reaches,
  carried by the bundle and its `--lockfile`, for every language.
- [Allowed and disallowed paths and modules](file-formats.md#allowed-and-disallowed-paths-and-modules):
  what the bundle may carry. Every offender is named and nothing is written.
- [`excludeModules`](file-formats.md#excluded-modules): dependencies treated as
  not installed.
- [`allowMissingImports`](file-formats.md#allowed-missing-imports): imports a
  JS build may miss, static ones included, without failing or a warning.

## Output

By default a JS bundle is written as `stasis.code.br` in the directory its
paths are relative to: the project root at or above the cwd (for a workspace
package, the workspace root), where `stasis run --bundle=load` looks for it;
with `--mainFields` or `--metro`, the cwd, so run it from the package's
directory. `--output` is relative to the cwd; with `--output=-` the summary
goes to stderr.

A [`.stasis.tgz`](file-formats.md#stasistgz) holds the bundle's files and
their lockfile; every command that reads a bundle accepts one. `--format=tgz`,
an `--output` named `stasis.tgz` or `<name>.stasis.tgz`, or the config's
`format: "tgz"` (or a run's `EXODUS_STASIS_FORMAT=tgz`) writes one, and all
that are given must agree. Without `--output` the bundle is the root's, in the
format of the config's `bundleFile` where it names one, else found as a run
finds it ([discovery](file-formats.md#discovery)). It records no
`reason` for `stasis audit --reason` and `--why`. `--add` merges into one as
into a `stasis.code.br`.

Under `--add`, a file both bundles carry with different content fails; with
no bundle on disk, it is a plain write.

```sh
stasis bundle src/index.js            # writes stasis.code.br in the project root
stasis bundle --add src/worker.js     # merges the worker's graph into it
```

`--add` refuses a bundle or `--lockfile` rooted elsewhere than the fresh
build, naming both roots: rebuild without `--add`. That follows writing a
`stasis.lock.json` or `stasis.code.br` in a package nested below the build's
root, which roots later runs and builds there (see
[discovery](file-formats.md#discovery)); `stasis bundle` warns when it does,
naming the path at the root to write it at instead.

## Companion lockfile (`--lockfile`)

`--lockfile=stasis.lock.json` also writes a lockfile of the same graph, with
integrities instead of content. With `--conditions` it attests the
conditions-selected graph, so a plain `stasis run --lock=frozen` fails closed:
pair it with `--bundle=load`, or replay the conditions. Under `--add` it is
merged like the bundle, and refused if none is there (write it from the first
build, or drop it).

A JS build, with or without `--lockfile`, is checked against the lockfile at
the `--lockfile` path, else the project's (`EXODUS_STASIS_LOCK_FILE`, else the
root's), in the project's run mode (`EXODUS_STASIS_LOCK`, or `frozen` where
`stasis.config.json` pins it, see [modes](run.md#modes)); with neither,
`frozen` if the lockfile exists, `add` if it doesn't or under `--add`:

| Mode | Behavior |
| - | - |
| `add` | The build must agree with each file and module the lockfile records; `--lockfile` writes the one built (with `--add`, merged with the one there). |
| `frozen` | As `add`, but the lockfile must exist and attest every file built, and the bundle must load with it under `stasis run --lock=frozen --bundle=load`. It is left unchanged: `--lockfile` and `--lockfile-only` write nothing. |
| `replace` | The existing lockfile is not read; `--lockfile` is required and writes the one built (with `--add`, of the merged bundle). |
| `ignore` | The lockfile there is neither read nor written; `--lockfile` and `--lockfile-only` are refused. |
| `none` | There must be no lockfile there; `--lockfile` and `--lockfile-only` are refused. |

A checked build prints
`[stasis] Held 6591 files in 346 packages from src to stasis.lock.json` to
stderr. To overwrite the lockfile, set `EXODUS_STASIS_LOCK=replace` (or `add`,
to keep what it records). Under `--add`, the existing bundle is checked against
it too. What the lockfile, or the bundle `--add` adds to, records of a
dependency's [`integrity`](file-formats.md#stasiscodebr) and `patch` is
checked against how it was installed.

`--lockfile-only` writes, byte for byte, the lockfile `--lockfile` would, at
`--lockfile`'s path, else the one the build is checked against; under the
default `frozen`, it only checks an existing one. The bundle is still built and
checked, so the lockfile is refused wherever the bundle would be.

A Solidity or Rust build, alone or beside JS entries, is checked against no
lockfile. `--lockfile` and `--lockfile-only` write its lockfile where none is
there: one there is refused, never read (remove it to write it anew), and so is
`frozen` given, which would hold the build to one. A `.php`, `.sh`/`.bash` or
`.teal` bundle has no lockfile.

```sh
stasis bundle --lockfile-only src/index.js   # writes stasis.lock.json, or checks the build against an existing one
stasis bundle --lockfile-only src/lib.rs     # writes stasis.lock.json, refused if one is there
```

## Dependencies from the lockfile (`--deptree`)

`--deptree` lays the dependencies out in memory from the lockfile that
installs the cwd, as [`stasis github-bundle`](github-bundle.md#dependencies)
does, with nothing installed. In a checkout, the bundle is the one a fresh
install and a plain `stasis bundle` give, except that each dependency's `repo`
records the commit it was published from. Without `--deptree`, `stasis bundle`
reads only the installed dependencies, and fetches and caches nothing.

```sh
git clone https://github.com/owner/name && cd name
stasis bundle --deptree --lockfile=stasis.lock.json src/index.js
```

- The lockfile is whichever of `pnpm-lock.yaml`, `yarn.lock`,
  `package-lock.json`, `soldeer.lock` and `Cargo.lock` installs the cwd; none, more than one,
  or the other language's (a `soldeer.lock` for JS entries) is refused; a JS
  lockfile's `node_modules` serves `.sol` entries too. Of more
  than one, entries all `.rs` take `Cargo.lock`, and entries none of which is
  `.rs` the others, as a Rust build reads no other tree and no other build
  Cargo's: `src/index.js` beside a `package-lock.json` and a `Cargo.lock` is
  built of the `package-lock.json`. The
  config's [`lockfiles`](github-bundle.md#several-lockfiles-lockfiles) replace
  it; where none installs the cwd, those
  [installing the entries](github-bundle.md#the-entries-lockfiles) do.
- Nothing may be installed where a tree installs (each of the lockfile's
  projects' `node_modules`, Soldeer's `dependencies`, or Cargo's `vendor/`),
  not even a link.
  Every refusal comes before anything is fetched.
- Only the bundle and `--lockfile` are written in the project. Fetches are
  cached in the user cache directory, or `STASIS_CACHE_DIR` if set (see
  [audit](audit.md#repository-advisories)).
- The tree is never [lazy](github-bundle.md#lazy---no-lazy): every package is
  fetched first, every tarball, zip and crate checked against the lockfile.
  [Electron](github-bundle.md#electron)'s binary is laid out as by
  `github-bundle`, once the build reads it. An npm
  tarball in npm's cache or stasis's own is read from there. A Soldeer git
  dependency on GitHub is fetched with `GITHUB_TOKEN` if set, a private npm
  package with the token `github-bundle` uses.
- Repos GitHub doesn't show as public are stamped `"private": true`, as by
  [`github-bundle`](github-bundle.md#private-repositories).
- `entries` and `extra` apply as without the flag, and
  [`installDevDependencies`](github-bundle.md#devdependencies-installdevdependencies)
  and a [`.yarnclean`](github-bundle.md#yarnclean) as in `github-bundle`. No
  entry can set `deptree`.
- `--babel` and `--metro-resolver` are refused: they run the project's code from
  disk, where nothing is installed. `--babel-aliases` takes the same aliases
  without running anything. `--cargo` and `--cargo-target` are refused too:
  they run cargo and rustc, so a Rust build's features are the manifests'
  replay, as [`github-bundle`](github-bundle.md#cargo) resolves them.
- A Rust build is run from its Cargo workspace's root, where `vendor/` is laid
  out: from a member below it, it is refused, as is an entry in a package below
  it that is none of its members.

## Entry options (`stasis.config.json`)

The `entries` of the cwd's [`stasis.config.json`](file-formats.md#stasisconfigjson)
map each entry path, relative to the cwd (or a
[glob pattern](#entry-patterns)), to the flags to build it with, named without
the `--`:

```json
{
  "entries": {
    "index.js": { "metro": true, "metro-resolver": true, "platforms": ["ios", "android"] },
    "node_modules/@react-native-community/cli/build/bin.js": { "metro": false }
  }
}
```

An entry may also restrict what its build carries:

```json
{
  "disallowedModules": ["request"],
  "entries": {
    "src/worker.js": { "allowedPaths": ["src/worker", "node_modules"], "allowedModules": ["@exodus/bytes"] },
    "src/index.js": { "disallowedPaths": ["src/worker"] }
  }
}
```

A boolean flag takes `true` or `false` (the default), any other a string as on
the command line, and a list (`platforms`, `conditions`, `mainFields`,
`resources`, `cargo-features`, `define`) also an array of strings. `output`,
`lockfile`, `lockfile-only`, `brotli-quality`, `add` and `deptree` can only be
flags. `stasis build` reads an entry's `jsx`, `flow`, `define`,
`metro`/`platforms`, and `conditions`/`mainFields`/`vite` where the bundle
records none for it, from the config a bundle carries (see
[build](build.md#entry-options-stasisconfigjson)).

- `stasis bundle` with no entries bundles every entry named there; an entry
  named there is built with its options, and no flag may be given but those
  six and the consent flags below.
- `babel`, `metro-resolver`, `cargo` and `cargo-target` run a program (the
  project's Babel config, its `metro-resolver`, `cargo` and what its
  `.cargo/config.toml` names, `rustc`), so the config alone can't make
  `stasis bundle` run anything: an entry setting one fails unless its flag is
  given too, as consent (`cargo-target` with the same value, as
  `--cargo-target=host`). The flag fails where no entry given sets it, and
  applies only to those that do. `babel-aliases` and `flow` need no consent.
- The entries given must be all named there or none. If none is, they are
  built with the flags exactly as without the config.
- Entries with different options or languages (JS, `.sol` and `.rs`) are built apart
  and merged as `--add` merges; their paths must be relative to the same root.
  An import they resolve apart keeps each resolution, none under `"*"`, which
  every lookup missing its own key falls back to: a bundler's (`--mainFields`,
  `--vite`, `--metro`) under its conditions and `mainFields`, which
  [`stasis build`](build.md) of its entry looks up, and a Node build's under
  Node's conditions, which `stasis run` and `stasis build --platform=node` look
  up, a run under other conditions (`--conditions`, `--no-addons`) included,
  never a bundler's (see [`imports`](file-formats.md#stasiscodebr)). So does
  one a Node build resolves under `require()` and `import()` apart, or misses,
  where a bundler resolves it. So an app built with [`--vite`](#vite---vite)
  shares a bundle with a worker built with other
  conditions, and with the services they share code with. The bundle and its
  lockfile record the conditions and `mainFields` of each entry built with any
  (see [`entryOptions`](file-formats.md#stasislockjson)), so
  [`stasis build`](build.md) of it needs neither flags nor the config; one
  built two ways records none, and its build names one's flags. Two builds
  with the same conditions (and, for bundlers, `mainFields`) resolving it apart
  are refused: a bundle holds one resolution for each.
  `--add` keeps an import apart so where the bundle there already does; where
  that bundle records it under `"*"`, nothing says which of its builds resolved
  it, and `--add` is refused: bundle the entries in one run.
- The config's `resources` applies to every entry's graph, except where an
  entry sets its own, which replaces it for that graph only. The config's
  `extra` is added once, by the config's `resources`.
- An entry's `allowedPaths`, `disallowedPaths`, `allowedModules` and
  `disallowedModules` (see
  [Allowed and disallowed paths and modules](file-formats.md#allowed-and-disallowed-paths-and-modules))
  apply to its own graph, without `extra`, beside the config's, neither
  overriding the other; entries with the same options and rules are built
  together, and an error names them all. Its `excludeModules` and
  `allowMissingImports` likewise apply to its own build, beside the config's
  (see [Excluded modules](file-formats.md#excluded-modules) and
  [Allowed missing imports](file-formats.md#allowed-missing-imports)).

`stasis run` ignores `entries` but an entry's [`reason`](#entry-reasons);
`stasis github-bundle` reads them but runs nothing (see its
[Entries](github-bundle.md#entries)).

```sh
stasis bundle --metro-resolver   # bundles index.js with --metro and bin.js without
stasis bundle --metro-resolver --output=app.br index.js
```

### Entry reasons

An entry's `reason`, `"build"`, `"tool"` or `"test"`, tells the code that
builds or deploys the app, a tool run beside it, or its tests, from the code the
app runs (`reason` unset). It is set in `entries` alone, never by a flag. Its
build's own consumer in the bundle's `reason` map takes it as a suffix:
`bundle:build`, `bundle:tool` or `bundle:test`, and under `metro`,
`bundle:metro:build`, `bundle:metro:tool` or `bundle:metro:test`, for
[`stasis audit --reason=build`](audit.md) (which takes every `*:build`),
`--reason=tool` (every `*:tool`) or `--reason=test` (every `*:test`). Where it
is unset, a [Foundry script or test](#foundry-scripts-and-tests), and what it
reaches, has one by its name. What a build pulls in of its own keeps its
consumer, whatever the entry's `reason`: what a [`--metro`](#metro---metro)
build's configs and toolchain reach, `bundle:metro:build`; what only
`next build` runs under [`--next`](#deployed-and-build-only-code),
`bundle:next:build`. Entries of different reasons are built apart, as entries
of different options are.

```json
{
  "entries": {
    "index.js": { "metro": true, "platforms": ["ios", "android"] },
    "scripts/codegen.js": { "reason": "build" },
    "scripts/release.js": { "reason": "tool" }
  }
}
```

Here `index.js`'s files are `bundle:metro`'s, what its configs reach
`bundle:metro:build`'s, `scripts/codegen.js`'s `bundle:build`'s and
`scripts/release.js`'s `bundle:tool`'s. With `"reason": "tool"`, `index.js`'s
would be `bundle:metro:tool`'s beside `bundle:metro:build`; with
`"reason": "build"`, all of them `bundle:metro:build`'s.

Beside a `"metro": true` entry, an entry in `react-native` or in
`@react-native-community/cli` (or one of its `cli-*` packages) is Metro's, and
`"build"`'s where no `reason` is set: React Native's CLI and its bundle and
codegen scripts build the app with Metro. Its consumer is
`bundle:metro:build`, beside what the Metro configs and toolchain reach.

```json
{
  "entries": {
    "index.js": { "metro": true, "platforms": ["ios", "android"] },
    "./node_modules/react-native/cli.js": {},
    "./node_modules/@react-native-community/cli/build/bin.js": {},
    "./node_modules/react-native/scripts/bundle.js": {},
    "./node_modules/react-native/scripts/generate-codegen-artifacts.js": {}
  }
}
```

Here all four scripts are `bundle:metro:build`'s, and `stasis run` of any of
them `run:build`'s. A `reason` set on one of them still wins, under Metro:
`"reason": "tool"` makes it `bundle:metro:tool`'s.

[`stasis run`](run.md) of an entry with a `reason` names its own consumer alike:
`run:build`, `run:tool` or `run:test`, not `run`.

### Entry patterns

A key may be a glob pattern, each path it matches an entry with its options:

```json
{ "entries": { "apps/*/src/index.js": { "metro": true, "platforms": ["ios", "android"] } } }
```

Node's `fs.globSync` expands it from the config's directory, as for
[`extra`](file-formats.md#stasisconfigjson): `*`, `?`, `**` (no dotfile
directories), `{a,b}`, `[ab]` and `!(a)`. A key with none of these is a path.

- A pattern matches nothing in a `node_modules` directory: name such an entry
  by its path.
- A pattern matching nothing stands for itself (a missing entry), so
  `app/[id].tsx` can be named by its path, unless that path matches another
  file as a pattern (`app/i.tsx`).
- Two keys naming the same file are refused, whatever options they set: leave
  it out of the pattern (`apps/!(web)/src/index.js` beside
  `apps/web/src/index.js`).
- A pattern with a `.` or `..` segment other than a leading `./`, in a brace
  list too, is refused, as
  [`stasis build`](build.md#entry-options-stasisconfigjson) can't match against
  it. A path's `..` is resolved as usual.
- An entry given on the command line counts as named if a pattern matches it.

## Next.js apps (`next.config.*`)

An entry that is a Next.js app's `next.config.js`, `.mjs`, `.ts` or `.mts`
also stands for the files `next build` takes by name, found as Next 16 finds
them, each an entry with its options:

```sh
stasis bundle --typescript --resources=svg,woff2 apps/web/next.config.ts
```

- `app` and `pages` are looked for in the config's directory, else its `src/`;
  in different directories they are refused. With neither, the config is an
  entry alone.
- From `app`, at any depth: each `page`, `route`, `layout`, `template`,
  `default`, `loading`, `error`, `not-found`, `forbidden` and `unauthorized`,
  and each metadata route's code (`sitemap`, `icon`, `apple-icon`,
  `opengraph-image`, `twitter-image`, and numbered variants of the last four:
  `icon1`), used or not; directly in `app` only, `robots`, `manifest`,
  `global-error` and `global-not-found`. A private folder (`_components`) is
  left out whole. Static metadata files (`favicon.ico`, `robots.txt`) and
  `public` go in [`extra`](file-formats.md#stasisconfigjson).
- From `pages`: every file but a `.d.ts`.
- Beside the directory holding them, `proxy` (`middleware` before Next 16) and
  `instrumentation`; `instrumentation-client` in `src/`, else the config's
  directory.
- Each by an extension of `pageExtensions` (default `tsx`, `ts`, `jsx`, `js`),
  read from the config, not run: a list of strings, as a property or by
  assignment, is taken; any other value (a variable, a spread, a call) is
  refused, as is an entry that isn't a JS/TS, MDX or Markdown file
  (`page.vue`). Name the entries yourself then. An MDX page is followed as
  [MDX](#mdx) is; a Markdown page imports nothing, so is a resource: name `md`
  in [`--resources`](#resources-and-manifests).
- Where the config imports `nextra` or `@next/mdx`, the `mdx-components` file
  in its directory or `src/`. For `nextra` (4), also `md` and `mdx` among
  `pageExtensions`, and what its page map imports: the Markdown, MDX and
  `_meta` files of `content` or `src/content`, and the `_meta` files of `app`
  outside `_…` and `[…]` folders. An image nextra imports from Markdown
  (`![](./shot.png)`) isn't followed: name it in
  [`extra`](file-formats.md#stasisconfigjson). An `mdxOptions.format` other
  than `'detect'` (nextra's default) is refused: stasis reads `.md` as
  Markdown and `.mdx` as MDX, as `'detect'` does.
- The config is read by the build's [defines](#defines---define), as the scan
  folds a test: a branch they keep from running sets nothing, and of a `?:`
  they decide, the side taken is the value. The test may read a `const` at the
  config's top that is its name's one binding, declared before it:

  ```js
  const isDev = process.env.NODE_ENV !== 'production'
  export default { pageExtensions: isDev ? ['tsx', 'ts', 'dev.tsx'] : ['tsx', 'ts'] }
  ```

  With `--define=process.env.NODE_ENV='"production"'`, as `next build` runs,
  that is `tsx`, `ts`; with no define deciding the test, it is refused.
- A set of `pageExtensions` in a branch the defines don't decide (an `if`, a
  `?:`, the right side of `&&`, `||` or `??`, a `switch`, a loop or a `try`,
  and any branch within one), or after an early exit from one (a `return`,
  `throw`, `break` or `continue`), is refused too, unless a set that surely
  runs gives the same list: else Next may take its default. A set on each side
  of an `if` or `?:` surely runs.

  ```js
  const config = {}
  if (process.env.MDX) config.pageExtensions = ['page.tsx', 'page.ts']
  export default config
  ```

  With `--define=process.env.MDX='""'`, that is the default; with
  `--define=process.env.MDX='"1"'`, `page.tsx`, `page.ts`; with neither, it is
  refused.
- A link is followed; one leading nowhere is skipped.
- A file also named directly is one entry. A pattern
  (`apps/*/next.config.ts`, see [Entry patterns](#entry-patterns)) stands for
  each app it matches. `stasis build` finds an entry's options by the key that
  is its path or a pattern matching it (see
  [build](build.md#entry-options-stasisconfigjson)), so it builds an app's
  files, which no key names, with the flags given.

Imports resolve by the build's options, not as Next's compiler does: not
through its aliases (an `app`'s React is Next's own copy), nor under
`react-server` for server components ([`--next`](#nextjs-toolchain---next) also
carries the files Turbopack resolves them to). Stylesheets are followed as code
(see [Stylesheets](#stylesheets-css)); images and fonts need
[`--resources`](#resources-and-manifests); `@/` and `#/` resolve through
`tsconfig.json` `paths` with [`--typescript`](#typescript---typescript); Next's
build-time `process.env.NODE_ENV` and `process.env.NEXT_RUNTIME` (`"nodejs"`
on the server) can be given with [`--define`](#defines---define).

In a workspace, the bundle's root is the workspace's (see [Output](#output)),
and the `stasis.config.json` naming the entry belongs there too: one in the
app's directory roots the build there, below the `node_modules` its
dependencies are installed in.

```json
{ "entries": { "apps/web/next.config.ts": { "typescript": true, "resources": ["svg", "woff2"] } } }
```

### Next.js toolchain (`--next`)

The app's files are what Next compiles; `next build` and `next start` read much
more. With `--next` (`"next": true` in the entry's options), the bundle also
carries it, so the app builds and serves from the bundle's files alone, with
nothing installed:

```json
{ "entries": { "apps/web/next.config.ts": { "typescript": true, "next": true, "resources": ["svg"] } }, "extra": ["apps/web/public"] }
```

- **Next**, the `next` package installed for the app, whole (its `.map` files,
  its own `node_modules` and any name no bundle may carry, such as an
  `.env.example`, aside): Turbopack and Next's server read its files by paths no
  import spells. Next's own `dependencies` (`@swc/helpers`, `styled-jsx`,
  `@next/env`, ...) are carried whole too: Turbopack resolves Next's files into
  them by conditions and fields Node's resolution doesn't take.
- **What Node loads from there**: each JS file of those packages is scanned as
  Node runs it (under `require` and `import`), and what it reaches carried:
  `sharp`, `semver`, `react-dom`'s server builds.
- **What Turbopack resolves of the app**: the app's entries (the config aside)
  are scanned again as each of Next 16's Turbopack contexts resolves them, and
  the files they reach are carried (not their edges, so `stasis run
  --bundle=load` still resolves as Node does): `tslib`'s `tslib.es6.mjs`,
  `detect-node-es`'s `es5/browser.js`, `@solana/kit`'s `index.browser.*`.

  | Context | Conditions | Fields, after `exports` |
  | - | - | - |
  | Client | `browser` | `browser`, `module`, `main` |
  | Server, server components | `node` (and `react-server`) | `module`, `main` |
  | Edge, edge server components | `edge-light`, `browser` (and `react-server`) | `browser`, `module`, `main` |

  Each also asserts `import` or `require` by the edge, `default`, `module`, and
  the mode: `production`, or `development` where the build
  [defines](#defines---define) `process.env.NODE_ENV` as `"development"`. An
  extensionless path probes `.tsx .ts .jsx .js .mjs .json` from the app, `.js
  .json` from a `node_modules`. `--mainFields` is refused with `--next`, and
  `--conditions` applies to Node's resolution alone.
- **The config's `turbopack.resolveAlias` and `resolveExtensions`**, which
  each context resolves the app by, as Next 16's Turbopack does. They are read
  without running the config, by the build's defines, as `pageExtensions` is
  (see [Next.js apps](#nextjs-apps-nextconfig)):

  ```js
  export default {
    turbopack: {
      resolveAlias: { underscore: 'lodash', '@ui/*': './src/ui/*', mocha: { browser: 'mocha/browser-entry.js' }, canvas: false },
      resolveExtensions: ['.web.js', '.tsx', '.ts', '.js', '.json'],
    },
  }
  ```

  - **`resolveAlias`** maps an import before it resolves, in the app and in its
    `node_modules` alike:
    - **Keys:** a key matches the request exactly (`underscore`, not
      `underscore/x`), or through its one `*`. An exact key wins, then the
      longest prefix.
    - **Targets:** a target resolves as the config's directory imports it.
      `./src/x.js` is relative to that directory, and `lodash` resolves from it,
      whatever package's import it maps. A list's first target that resolves is
      taken, and `false` maps to an empty module.
    - **By condition:** an object takes its first key that matches. That is
      `browser` in the client's context alone (not the edge's), else `default`.
      No other condition matches; where none does, the request resolves
      unaliased.
    - **Node's misses:** an import that misses Node's resolution but that a
      context resolves by an alias is no miss.
  - **`resolveExtensions`** replaces the extensions probed from the app's files,
    not from a `node_modules`.
  - **What can't be read is refused:** `turbopack` set other than as an object
    literal (a variable, a spread), or either setting other than as literals
    (`path.join(...)`), or by a test the defines don't decide. Each app takes
    its own config's settings: those of the innermost `next.config.*` entry
    whose directory holds its files.
- **Per-platform builds**: each package reached, by the app (as Node or
  Turbopack resolves it) or by Next, whose
  `optionalDependencies` hold installed packages with an `os`, `cpu` or `libc`
  is carried with those packages whole, theirs in turn: Turbopack
  (`@next/swc-*`), `sharp`'s build and the libvips it loads, `lightningcss`'s
  and Tailwind's `oxide`. Only those installed are carried, so the bundle builds
  on the platform it was made on. A per-platform package's loader misses the
  builds of other platforms, and computes the name of its own: neither is
  reported, nor is a miss in Next or its dependencies, which Turbopack resolves
  through its own aliases.
- **Configs** Next and its loaders find by name, from the config's directory:
  the nearest PostCSS config (`postcss.config.*`, `.postcssrc*`, as Turbopack
  finds them) and each plugin it names by string, or the `package.json`'s
  `postcss`; a Babel config (`.babelrc*`, `babel.config.*`) and the plugins and
  presets it names; `tailwind.config.*`, `jsconfig.json`; the nearest
  `.browserslistrc` or `browserslist`; and the `tsconfig.json` (or
  `typescript.tsconfigPath`) with each config it `extends`. A plugin's own
  imports are followed, as Next's are; one that a config names but isn't
  installed is warned of and left out. A YAML PostCSS config is refused, its
  plugins unread: write it as `postcss.config.mjs` or JSON.
- **`typescript.tsconfigPath`**, a string or a `?:` of strings, read by the
  build's defines as `pageExtensions` is (see
  [Next.js apps](#nextjs-apps-nextconfig)). Where they don't decide it, each
  side is carried, and `tsconfig.json` where no set surely runs (as after
  `if (phase !== 'phase-production-build') return {}`), if the tsconfigs alias
  imports alike (the same `baseUrl` and `paths`); else it is refused.
- **The root**: each `package.json`, `pnpm-workspace.yaml`, `lerna.json` and
  lockfile from the app's directory up to the bundle's root, which Next finds
  its root by, so no `outputFileTracingRoot` is needed.
- **TypeScript's setup**, which Next checks for even with type checking off,
  for an app with a `tsconfig.json` or TypeScript files: `typescript`'s
  `package.json`, `lib/typescript.js`, and the `tsc` its `bin` names with what
  that requires (`experimental.useTypeScriptCli`, the default); `@types/react`'s
  and `@types/node`'s `package.json` and `index.d.ts`. No other declaration is
  carried, so type checking can't run from the bundle: set
  `typescript.ignoreBuildErrors` in the config, and check types where the app is
  installed (CI).
- **Nextra**, where the config imports it, whole: its loader and page map are
  read by paths no import spells.
- Each bundled package's `package.json`, as with
  [`--package-json`](#resources-and-manifests).

Not carried: a package's `bundledDependencies`, in its own `node_modules`,
which no lockfile locks (Tailwind's WASM fallback); `public`, which goes in
[`extra`](file-formats.md#stasisconfigjson); `.env` files; and what
`next build` writes (`.next`, `next-env.d.ts`). The bundle holds files, not a
package manager's links: an npm or Yarn `node_modules` tree resolves as
[extracted](extract.md), while a pnpm one needs the links its lockfile lays out
(each importer's `node_modules`, `node_modules/.pnpm/node_modules`), which
`stasis extract` doesn't write. Nor are `node_modules/.bin` links carried: run
`node node_modules/next/dist/bin/next build` (and `start`).

`--next` needs a `next.config.*` among the entries, a full-scope build, and
`next` installed for each app; it is refused otherwise.

#### Deployed and build-only code

The bundle's `reason` map tells the code a deployment of the app runs from what
only `next build` (or `next dev`) runs, for triaging an advisory: a flaw that
takes malicious input is a deployment's to fix, not the build's. A deployment
runs what `next start` loads, and what `next build` writes into the app's output
(`.next`): the server's routes and the browser's chunks are compiled from the
app's code and from Next's, polyfills and all. What a deployment runs is
attributed to `bundle`, as the app's own graph is (or, by the entry's
[`reason`](#entry-reasons), `bundle:build`, `bundle:tool` or `bundle:test`); the rest `--next`
carries, whatever that `reason`, to `bundle:next:build` (`stasis audit --reason=bundle:next:build`, or
`--reason=build`), as a [`--metro`](#metro---metro) build's own dependencies go
to `bundle:metro:build`. Unlike `--metro`'s `bundle:metro` sources, deployed
code runs under Node too, so it keeps `bundle`. A package with files of both
(Next, for one) is both consumers' in `stasis audit`, and so is its
`package.json`. A deployment runs:

- The app's graph: its entries, what they import (as Node resolves it and as
  Turbopack does), and the `package.json` that `next start` reads.
- Next's own code, but what only its build, its dev server and its tooling run,
  of what a deployment doesn't reach: its build (`dist/build`, Turbopack's
  loaders and webpack's), its CLI's other commands, `next export`, its
  telemetry, its dev server and dev overlay (`dist/server/dev`,
  `dist/client/dev`, `dist/next-devtools`), its test mode, the `.dev.js`
  runtimes, React's development builds, and what it vendors for them alone
  (Babel, its webpack loaders and CSS tooling, `terser`, its font loaders,
  `@vercel/nft`, `react-refresh`, ...). Turbopack and webpack compile the app's
  output from the rest of Next by aliases Node's resolution doesn't take: a
  module's `.browser` variant for the browser, `compiled/process`, `buffer` and
  the other polyfills for a Node builtin the browser lacks, `next/link`'s
  app-router build, the React Next vendors for each route's server, the default
  pages and error pages. A deployment reaches into Next's build from Next's
  server (`dist/server/next-server.js` and the `*.runtime.prod.js` runtimes, as
  a standalone server starts too); from what `next start` runs (`bin/next`'s
  requires, but the commands it runs other than `next start`); from what
  `next build` compiles into each route and the client from its own build's
  directory (the route templates, `dist/build/polyfills`, and what its loaders
  and SWC import into the app's code, such as a server action's
  `next-flight-loader/server-reference.js`); from the `*.external.js` modules a
  compiled route requires; and from what the app imports of Next. That reach is
  Node's resolution, static, stopping where Next's own trace of its server stops
  (`collect-build-traces.js`: the `.dev.js` runtimes, `compiled/webpack`, ...)
  and at Next's dev server. Next's ESM build counts as its CommonJS one, which
  Turbopack compiles the client from. Next's other files (data, styles,
  licenses, a `package.json`) go with the package they ship in, Next or one it
  vendors: deployed where code of it is.
- The runtime the bundler writes into every chunk set: Turbopack's, built into
  Next's per-platform SWC (`@next/swc-*`), or webpack's (`compiled/webpack` and
  `compiled/mini-css-extract-plugin`, which writes the loading of CSS chunks).
  Which bundler builds the app is read from the scripts of the app's
  `package.json` that run `next build`: Turbopack from Next 16 but with
  `--webpack`, webpack before it but with `--turbopack`. Where no script runs
  `next build` (a CI that runs it itself), both are taken as deployed. A
  `next.config.ts` deploys `@next/swc-*` too: `next start` compiles it with
  them, reading the `tsconfig.json` (with each config it `extends`) as it does.
- Every other package that code or the app reaches, whole (a bundler resolves
  it by fields Node's resolution doesn't take), with its per-platform builds;
  React's development builds (installed or vendored) aside.

The rest is `bundle:next:build`: the rest of Next, the configs and the plugins
they name (PostCSS, Tailwind and its `oxide`, `lightningcss`, ...), what
Turbopack runs PostCSS with, TypeScript's setup, the root's files, and React's
development builds. Both rules err toward deployed: Next's code is deployed but
where it's known not to be, and reachability is static, so what a deployed file
requires on a path a deployment doesn't take counts as deployed (`caniuse-lite`,
through the browserslist that Next's SWC options read).

## Resolution

By default imports resolve as Node does: `exports`/`imports` with Node's
conditions, `main`, extension and index probing.

- `--conditions=react-native,browser` adds conditions, without legacy
  `mainFields` or platform suffixes.
- `--mainFields=react-native,browser,main` honors legacy package entry fields
  in that order, including the `browser` field's object form (file redirection
  and `false` stubs).
- `--vite` resolves as Vite's client build does, see [Vite](#vite---vite).

A file can import its own package by name (`app/util` from a file of `app`),
through that package's `exports` alone, before any `node_modules`, as Node,
esbuild, webpack 5 and Metro resolve it. The package is the nearest
`package.json` above the file.

An import that misses (`import`, `export … from`, `import()` or `require()`)
resolves again without its query or fragment, as Vite, esbuild and webpack
resolve it: `./logo.svg?react` (svgr), `import('./logo.svg?svgr')`,
`./logo.svg?url`, `./style.css?inline` and `./icons.svg#check` reach the file
before the `?` or `#`, recorded under the specifier as written. A `.svg` or
other asset is then held to [`--resources`](#resources-and-manifests) as an
import of it is, behind an `import()` too. A `.wasm` is a WASM module, which
needs none (see [native addons](#native-addons)): Prisma's edge client's
`import('./query_compiler_fast_bg.wasm?module')`.

- Not onto a JS, TS or JSON file (`./worker.js?worker`, `./dep.mjs?v=1`):
  Node loads each such URL as a module of its own, which the bundle's one file
  can't stand for, so it is a miss like any other.
- Not onto a WASM module imported under another URL too (`./m.wasm?a` beside
  `./m.wasm?b` or `./m.wasm`), for the same reason: the first URL the scan
  meets is carried, each other is a miss. `import source`, which gives the
  module uninstantiated, is none.
- Not under `--metro`, as Metro never drops one.

An import that doesn't resolve, or resolves outside the project root, fails
the build where the entries load it eagerly (static `import` and
`export … from` chains); behind a `require()` or `import()` it is a warning,
and falls through at load. A miss `stasis.config.json`'s
[`allowMissingImports`](file-formats.md#allowed-missing-imports) matches is
neither. A file outside the root is never carried. Where
only one of a file's `require()` and `import()` leaves the root, the other's
edge is kept. An import inside the root for one `--platforms` target and
outside it for another fails the build.

### Vite (`--vite`)

`--vite` (`"vite": true` in an [entry's options](#entry-options-stasisconfigjson))
resolves as `vite build` resolves an app for the browser, with Vite's own
defaults (`defaultClientConditions`, `defaultClientMainFields`):

- conditions `module`, `browser` and the mode's, beside `import` or
  `require` and `default`. The mode is `production`, as `vite build`'s, or
  `development` where the build's [define](#defines---define) gives
  `process.env.NODE_ENV` that value, as Vite's dev server does.
- `mainFields` `browser`, `module`, `jsnext:main`, `jsnext`, then `main`.

So it is `--conditions=browser,production
--mainFields=browser,module,jsnext:main,jsnext,main`, and is recorded as that
for [`stasis build`](build.md) (see
[`entryOptions`](file-formats.md#stasislockjson)). `--conditions` adds to
Vite's, as a config spreading `defaultClientConditions` into
`resolve.conditions` does; a config listing its own `resolve.conditions` or
`resolve.mainFields` instead is built with `--conditions` and `--mainFields`.
Vite's `resolve.alias` is not read. An SSR build (`vite build --ssr`) leaves
its dependencies to Node by default, so its entry is built without `--vite`.

### Resolved and named files

A string literal's `require.resolve('x')` resolves as `require('x')` does, and
its target is bundled: `@tailwindcss/node` registers the loader it names that
way. `new URL('./x.wasm', import.meta.url)` bundles the file it names, code
scanned as a module and anything else as a
[resource](#resources-and-manifests), but never an env file (`.env`,
`.env.*`, `*.env`, which hold secrets and a run reads as absent) or a name no
bundle may carry (see [file formats](file-formats.md)). A miss of either is no failure. Neither
is followed under `--metro`, in the app or in what the build runs in Node (see
[Metro](#metro---metro)): React Native's toolchain names by
`require.resolve()` the files Metro bundles (`InitializeCore`, the polyfills),
Flow that Node can't parse.

### Conditions

The conditions each mode asserts for `exports` and `imports` maps (`default`
always matches):

| Mode | Conditions |
| - | - |
| Node (default) | `node`, `import` or `require`, `module-sync`, `node-addons`, then `--conditions` |
| `--mainFields` | `import` or `require`, `module`, then `--conditions` |
| `--vite` | `import` or `require`, `module`, `browser`, `production` (or `development`), then `--conditions` |
| `--next`, beside Node's | `import` or `require`, `module`, the mode's, and each Turbopack context's (see [`--next`](#nextjs-toolchain---next)) |
| `--metro`, `--metro --metro-resolver` | `import` or `require`, `react-native`, and `browser` on `web` |

Resolving as Node, `import` or `require` follows the edge (`import`,
`export … from` and `import()` assert `import`, `require()` `require`), so
`stasis run --bundle=load` lands on the file Node would. An `exports` map
listing `node` first takes that branch whatever `--conditions` adds. A
specifier a file resolves one way only (an `exports` map with just a `require`
branch, both `require()`d and `import()`ed) is kept under the resolving one's
conditions, and misses the other way under `--bundle=load` too (see
[`imports`](file-formats.md)).

Under `--mainFields`, `--vite` and `--metro`, `import` or `require` follows the
importing file's format. `uuid` 9, whose `exports` lists `node` first, resolves to its
`browser` target under `--mainFields=browser,module,main --conditions=browser`,
and under `--metro` to the first of its `react-native`, `default` and, on
`web`, `browser` targets. `--metro-resolver` is given `react-native` and adds
the rest itself. `--mainFields` also asserts `module`, for an `import` and a
`require()` alike, as esbuild and webpack 5 do; Node and Metro never do. webpack
also asserts `webpack` and `production` or `development`: add them with
`--conditions` where a package's map tells them apart.

### Node builtins

Resolving as Node, a builtin (`fs`, `node:fs`) is left to the runtime, not
bundled. Under `--mainFields` and `--metro`, a bare builtin name (`buffer`,
`events`) is the installed npm package of that name, unless a
`browser`/`react-native` map entry for it (`{"fs": false}`) applies; a `node:`
specifier, or a name no installed package resolves, stays a builtin, recorded
but not bundled (where Metro and webpack would fail the build).

### Native addons

A `require()` (or `require.resolve()`) that resolves, as Node resolves it, to
a native addon (a `.node` file) bundles the addon as a
[resource](#resources-and-manifests) needing no `--resources` entry: one named
whole (`require('./addon.node')`), and the
`main` of a package, as napi-rs lays out each platform's binary
(`require('@swc/core-linux-x64-gnu')`, whose `main` is
`swc.linux-x64-gnu.node`). The other platforms' packages aren't installed, so
their `require()`s stay a warning.

WebAssembly (a `.wasm` file) is carried as an addon is, here and below, and
by an `import`, `export … from` or `import()` too, which Node loads as a WASM
module: code also loads one by its path, as `@workflow/next`'s loader
`require.resolve('@workflow/swc-plugin')`s the SWC plugin `@swc/core` loads,
that package's `main`, `swc_plugin_workflow.wasm`. What a WASM module an
import instantiates imports in turn (its import section's module names, such
as wasm-bindgen's `./lib_bg.js`) is resolved and carried as an `import` of
it, but V8's `wasm:` builtins; a `.wasm` that doesn't compile imports nothing,
as Node fails to load it alike. Under
`stasis run --bundle=load` a WASM module is served from the bundle's bytes (see
[run](run.md#webassembly-modules)); a path is the bundle's resolution, its file
read from disk, or from the bundle with
[`--fs`](file-formats.md#filesystem-captures-stasis-run---fssync----fsasync).

A `require()` whose argument isn't a string literal is a warning and falls
through at load, unless it names a native addon by a partly spelled path:

```js
const target = `${process.platform}-${process.arch}`
module.exports = require(`./native/lib_${target}_nodejs.node`)
```

Resolving as Node, every file there the path can spell is bundled, for every
platform (`native/lib_linux-x64_nodejs.node`,
`native/lib_darwin-arm64_nodejs.node`, …), each with an edge of the specifier
that spells it, as a [resource](#resources-and-manifests) needing no
`--resources` entry.

- The path is a template literal, or strings joined by `+`, starting with `./`
  or `../`, ending in `.node` (or `.wasm`), with at least one expression.
- An expression stands for any run of characters within one name, never a
  `/`: `` `./prebuilds/${platform}-${arch}/addon.node` `` names each
  `prebuilds/*/addon.node`, none deeper.
- Any other path, one spelling no file, and an `import()` stay a warning.
- Under `--mainFields` and `--metro` none is followed, except in the configs
  and toolchain a `--metro` bundle traces as Node code.

A package whose addon
[`node-gyp-build`](https://github.com/prebuild/node-gyp-build) loads names no
path at all, as `bufferutil` and `utf-8-validate` (which `ws` requires where
installed) do:

```js
module.exports = require('node-gyp-build')(__dirname)
```

node-gyp-build lists the package's `prebuilds/` at load, picks one for the
platform, and requires it by its absolute path. Resolving as Node, each
`prebuilds/*/*.node` beside the calling file is bundled, for every platform, as
a resource needing no `--resources` entry, with the package's `package.json`
it also reads. Each edge is node-gyp-build's, keyed from the file making the
`require()` as a run keys it: its `node-gyp-build.js` (its `index.js` before
4.6.0), so `../bufferutil/prebuilds/linux-x64/bufferutil.node`.

- The call is exactly `require('node-gyp-build')(__dirname)`, where
  `node-gyp-build` resolves to the package of that name. Another directory, or
  a `require()`d function called apart (`load(__dirname)`), names none.
- An addon the install built in `build/Release` or `build/Debug`, which
  node-gyp-build loads first, is not carried: `stasis github-bundle` runs no
  install script, so has none.
- Under `--mainFields` and `--metro`, as above.

An `import` of a `.node` file, which Node's ESM loader doesn't load, needs
`node` in [`--resources`](#resources-and-manifests), as does any `.node` or
`.wasm` file under `--mainFields` and `--metro`, except in the configs and
toolchain a `--metro` bundle traces as Node code. Under `stasis run --bundle=load`, Node
loads an addon from disk, so it must be there, checked before it runs against
the bundle's bytes or the lockfile's hash (see [run](run.md#native-addons)).
[`stasis extract`](extract.md) writes addons out with the rest.

### Metro (`--metro`)

`--metro --platforms=ios,android` resolves as Metro does: React Native's
[conditions](#conditions) and `mainFields`, and the `.ios`/`.android`/`.native`
suffixes, each platform separately, all in one bundle. `--platforms` is
repeatable and comma-separated (`web` too). Not with `--conditions` or
`--mainFields`.

- Its files are attributed to the `bundle:metro` consumer in the bundle's
  `reason` map (`stasis audit --reason=bundle:metro`; other builds use
  `bundle`), or to `bundle:metro:build`, `bundle:metro:tool` or `bundle:metro:test` by the entry's
  [`reason`](#entry-reasons); what only the project's configs and Metro's
  toolchain reach (below), the Metro build's own dependencies, to
  `bundle:metro:build` whatever its `reason`
  (`stasis audit --reason=bundle:metro:build`, or `--reason=build`); a file
  both reach, to both.
- Its code is `generic-javascript` (`.js`, `.jsx`) or `generic-typescript`
  (`.ts`, `.tsx`), which `stasis run --bundle=load` refuses to run under Node,
  except that a file whose name gives its format keeps it (`.json`, `.mjs`,
  `.cjs`, `.mts`, `.cts`), and one Node also loads (a config requiring it) is
  recorded as Node loads it.
- Its assets are Metro's default `assetExts` (`png`, `jpg`, `svg`, `ttf` and
  the like) plus each string the project's `metro.config.js` lists under
  `assetExts` (`assetExts.push('riv')`), read from its source, never run; one
  it filters out is still an asset.

Where the project has an `rn.config.json` (the config of
[`@preventive/rn`](https://github.com/PreventiveMeasures/libraries/tree/main/rn)'s
`rn-bundle`), it is read as `rn-bundle` reads it:

- `assetExts`: Metro's defaults plus its own where it has some (`["riv"]`), no
  Metro config read; the defaults alone with `"metroConfig": false`; else plus
  those of the Metro config its `metroConfig` names, else of
  `metro.config.js`.
- `sourceExts` and `assetResolutions`: Metro's defaults, then its additions.
  Only `sourceExts` of code a bundle carries count (`mjs`, `cjs`, `mts`,
  `cts`).
- One `rn-bundle` refuses fails the bundle: not a JSON object, an option stasis
  reads (these and the restrictions below, at the top level or in
  `development` or `production`) of the wrong type, or an extension added to
  `assetExts` or `sourceExts` that the other has.
- Its `allowedPaths` and `disallowedPaths` (globs of paths from the project
  root), `allowedModules` and `disallowedModules` (globs of package names), and
  those under `production`, each list a rule of its own, apply to the app's
  Metro build as to `rn-bundle`'s; those under `development` don't. A package
  matches by both its `package.json` name and the name it is installed under
  (an npm alias): forbidden if either is, allowed only if both are; a project
  file, by the project's name. Each rule is checked against every file of the
  Metro graph on every platform by real path (what the entries reach, what
  Metro and Babel add, each file of an asset), not the configs and toolchain,
  native build inputs or a transform's input. A violation fails the bundle,
  naming each file and rule:

```
stasis bundle: the --metro build takes what rn.config.json forbids:
  node_modules/nice/index.js is of evil, which matches "evil" of rn.config.json's disallowedModules
```

Without `--metro`, none applies.

A resource the app imports that isn't one of Metro's assets is consumed by a
Babel plugin before Metro collects dependencies (as `@exodus/i18n`'s
`plugin-inline-po` inlines a `require('./messages.po')`): it is carried as the
transform's input, attributed to `bundle:metro`, with no edge from its importer
and no asset registry, and still needs `--resources`.

Under `--metro`, an import or re-export listing only types
(`import { type A } from`, Flow's `import { typeof B } from`,
`export { type C } from`) is no edge; other builds record it. With `--babel`,
a TypeScript file's is an edge where the Babel config runs the TypeScript
transform with `onlyRemoveTypeImports`. `import {} from` is
always an edge; `import type` and `export type` never are.

Where Metro's resolution differs from Node's and esbuild's, it follows
`metro-resolver` 0.87.2 with the context Metro gives it
([`@preventive/rn`](https://github.com/PreventiveMeasures/libraries/tree/main/rn)'s
resolver):

- A package's `browser`/`react-native` map applies before its `exports`; a
  relative import takes the map of the package closest to its target.
- Where `exports` serves nothing (no condition Metro asserts matches),
  resolution falls back to the package's files: `main` through the map.
- The closest `package.json` counts: a subpath directory with its own
  (`ox/erc8010`) resolves through its `main`, not the root `exports`.
- A map with a target not starting `./` (a package name, a `../` path), or a
  number or boolean anywhere, is refused whole, as is an `imports` map with a
  key not starting `#`; an `exports` target with an empty, `.`, `..` or
  `node_modules` segment is refused on its own.
- A fallback array takes its first entry in `exports` and serves nothing in
  `imports`; a `null` key shadows the patterns that would match it; a target
  names its file exactly, with no extension or `index` probing.
- Where an `imports` map serves nothing, a `#` specifier falls back to the
  importer's `browser`/`react-native` map, then `node_modules`; from a package
  with no `imports`, it resolves nowhere.
- A directory in `node_modules` that resolves to nothing gives way to the next
  `node_modules` up; a package whose `main` resolves to nothing fails, without
  trying its root `index`.
- A map entry sending a relative path to a package name resolves nowhere; one
  sending a specifier to an absolute path fails it.
- A path ending in `/` names a directory (its `main` or `index`), never a
  file. Platform suffixes are tried with an extension only (`where.ios.js`,
  never `where.ios`).
- A `.d.ts` is no module: an entry field naming one resolves by its stem
  (`dist/index.d.ts` to `dist/index.js`).
- An asset resolves to itself or a scale variant (`@1x` to `@4x`), the lowest
  path that exists, also as a map target and under `--metro-resolver`; a path
  naming a scale variant (`./logo@2x.png`) resolves nowhere. Carrying one needs
  `--resources`. Its other files in its directory come with it, with no edge:
  each scale of its name and type, those for the platform where it has any
  (`logo@3x.ios.png`), else the generic ones; a link by its own name with its
  target's bytes, one from outside the project passed over.

It also carries the native build inputs of the packages shipping native code
(an `ios/` or `android/` directory, or a podspec) that the app links: those
the code graph reaches in `node_modules`; those the app's `package.json` lists
in `dependencies`, `peerDependencies` or `devDependencies`, from the nearest
`node_modules` holding them, none above the project root; and `react-native`.
No `react-native.config.js` is read: a package it disables is carried anyway,
one it adds from elsewhere isn't. Each one's whole tree is carried except the
JS and TypeScript Metro's graph owns, docs, secrets, names no bundle may carry
(`.npmrc`, `.yarnrc`, a pnpmfile and the like), build output (`build`,
`.gradle`, `.cxx`, `Pods`, `DerivedData`, nested `node_modules`) and prebuilt
binaries; so are its codegen specs, the `.js`, `.jsx`, `.ts` and `.tsx`
modules (not `.d.ts`) named `Native…` or `…NativeComponent` under the
directories its `codegenConfig` names, outside dot, `node_modules` and
`__tests__` directories. A workspace package linked, under any name, into a
`node_modules` its importer resolves from counts as such a package, carried
where it lies; one linked nowhere there is the project's own source. A package
reached only for an asset contributes nothing unless the app's `package.json`
lists it.

It also bundles what the build runs in Node, though the app doesn't import it:

- the cwd's `metro.config.js`, `react-native.config.js` and `rn.config.json`
  with the Metro config its `metroConfig` names, and with `--babel` or
  `--babel-aliases` its `babel.config.js`;
- React Native's CLI (`react-native/cli.js`);
- the `@react-native-community/cli/setup_env.sh` the CLI runs as each command
  starts, as a `shell` script with its executable bit, never traced;
- the `react-native.config.js` of each package `react-native config` reads;
- Metro as React Native's CLI plugin finds it, its workers, transform worker
  and minifier (whether or not the build minifies), and the transformers of
  stasis's Metro plugin where a config requires it (`withStasis()`);
- with `--babel` or `--babel-aliases`, React Native's Babel transformer and the
  plugins and presets the Babel config names, found by reading, never running,
  the modules `babel.config.js` reaches (the plugin and preset lists of the
  project's modules and Babel configs, `require.resolve()` calls,
  plugin-shaped strings in a Babel config) and resolved as `@babel/core`
  resolves them, from the project, else from the module naming them. A name a
  config computes rather than writes isn't found, nor is a project's own
  `transformerPath` or `babelTransformerPath` read.

These are bundled as Node entries (parsed, not run), with what they import
resolved as Node resolves it, each file in the format Node loads it in, even
one the app also imports, and their edges keyed under Node's conditions,
apart from Metro's `*` edges. An import there that Node misses but Metro
resolves is refused. A package only they reach has no native build inputs
carried.

A disabled import (a `browser`/`react-native` map entry set to `false`)
resolves to the project's
`node_modules/metro-runtime/src/modules/empty-module.js` where that file is
empty (only a `"use strict"` directive), else, as with `--mainFields`, to a
synthetic `.stasis/empty-module.js`.

`--babel` applies the aliases the project's Babel config sets (a
`babel-plugin-module-resolver` mapping `#local` to `./src` makes
`import '#local/abc'` reach `src/abc.js`). It runs the project's
`babel.config.(js|cjs|mjs|json)` for each file as Metro's transformer loads it,
with Metro's `caller` and each `--platforms` target, and needs `@babel/core`
installed in the project. Only the aliases apply: each file's own source is
scanned and carried, its edges keyed by the specifiers as written. Every
instance of the plugin the config lists counts, the first to map a path
winning; one a preset brings in doesn't. Not with `github-bundle`.

The Metro plugin (`withStasis()`) keys its edges the same way, each import as
written, under `--metro`'s conditions and `mainFields` (see
[`imports`](file-formats.md#stasiscodebr)), so no Node lookup takes Metro's
resolution. An import only Babel or Metro adds (a `@babel/runtime` helper,
`react/jsx-runtime`, `asyncRequire`, an asset's registry) gets no edge, but its
file is carried. Nor does an import a Babel plugin consumes (the `.po` above),
but the resource it names by path from the importer is carried under `metro`
(by real path, none outside the project root), as are an asset's other
scales. Under `--bundle=load`, the plugin refuses such a resource where the
bundle doesn't carry it or its bytes on disk differ, unless `--fs` serves it
(by the path the Babel plugin reads, not a symlink to the carried file); and
it checks every file of an asset, the module's own too, against the bundle's
bytes, unless `--fs=async` serves them and the directory listing Metro finds
them in (so a scale added on disk since the capture isn't part of the asset).

The static build carries those files too, as Metro's code, each scanned for its
own imports:

- under `--babel` or `--babel-aliases`: every `@babel/runtime/helpers/*.js` of
  each `@babel/runtime` a bundled file finds, `metro-runtime`'s module system
  (`src/polyfills/require.js`), and the polyfills `@react-native/js-polyfills`'
  `index.js` lists (read, never run);
- with an `import()`: `metro-runtime/src/modules/asyncRequire.js`;
- with JSX: `react/jsx-runtime`;
- with an asset: React Native's asset registry, resolved from its directory
  with no Babel alias, as React Native's Metro config names it:
  `react-native/asset-registry` (react-native 0.87 on, whose `exports` maps it
  to `src/asset-registry.js`) where that resolves, else
  `react-native/Libraries/Image/AssetRegistry` (a project's own
  `assetRegistryPath` isn't read).

`metro-runtime` and `@react-native/js-polyfills` resolve from the project,
else as Metro requires them: through `metro`, `@react-native/metro-config` (and
its `metro-config`) or React Native's CLI, beside which alone pnpm links them.
None is taken from outside the project root. Like the app's own code, they are
`bundle:metro`'s: they run in the app.

`--babel-aliases=aliases.json` takes the aliases from a JSON file of the
project instead, running nothing (the Babel config is still carried): the
object `babel-plugin-module-resolver` takes as its `alias`, mapping each alias
to a string.

```json
{ "#local": "./src", "^@lib/(.+)": "./lib/\\1", "lodash": "lodash-es" }
```

As in the plugin, a key starting with `^` or ending with `$` is a regular
expression whose groups (`\1`) its value can use; any other matches the
specifier it is, or one starting with it and `/`, keeping the rest. The first
key to match wins. A value starting with `./` or `../` is a path from the cwd,
any other a package name. The file must lie in the project, and isn't carried.
The aliases are the same for every `--platforms` target. Not with `--babel`.

Under either, a `package.json` `imports` target must still name the file
itself; an alias of the same name rewrites the specifier first.

It builds as Metro's release build (`react-native bundle --dev false`) does:
with [`--jsx` and `--flow`](#jsx-and-flow), and with `__DEV__` and
`process.env.NODE_ENV` [defined](#defines---define).

```sh
stasis bundle --metro --platforms=ios,android --resources=png,svg,ttf index.js
```

### TypeScript (`--typescript`)

`--typescript` resolves as tsc does: a `./x.js` (`.jsx`, `.mjs`, `.cjs`)
specifier with no such file on disk lands on its `./x.ts` or `./x.tsx`
(`.mts`, `.cts`), and an extensionless `./x` probes `./x.ts`, `./x.tsx` and
`./x/index.ts(x)`, also in package `main`/`exports`/`imports` targets and bare
subpaths. An existing `.js` always wins over its `.ts` twin. None of this
applies from or into `node_modules` by real path, so workspace packages linked
there resolve like the project's own files.

A workspace package whose `tsc` output is missing resolves to its sources: a
path into it naming a file missing under the `outDir` of the `tsconfig.json`
beside its `package.json` (`extends` followed) lands on the same place under
its `rootDir` (`./dist/foo.js` on `./src/foo.ts`). This applies to any path
resolution reaches, including the field `--mainFields` or `--metro` picks, a
`browser` map's target, each platform file Metro tries first
(`./dist/index.ios.js` lands on `./src/index.ios.ts` before `./dist/index.js`
on `./src/index.ts`), and the `exports` target of the package's import of its
own name (`dep/foo` from a file of `dep`), linked into a `node_modules` or not:

```json
{
  "exports": {
    ".": { "types": "./src/index.ts", "import": "./dist/index.js", "default": "./dist/index.js" },
    "./foo": { "types": "./src/foo.ts", "import": "./dist/foo.js", "default": "./dist/foo.js" }
  }
}
```

```json
{ "compilerOptions": { "outDir": "./dist", "rootDir": "./src" } }
```

Without `rootDir`, the root is the `tsconfig.json`'s directory, as in
TypeScript 6 (set it for an older tsc).

It is implied when every entry is TypeScript and their imports call for it.
At least one import must miss as the build resolves without it and land on a
source with it: `./x.js` or `./x` on disk as `./x.ts`, a directory import
(`./lib`, `./lib/`, `.`, `..`) as its `index.ts` or the source of its
`package.json` `main`, or a tsconfig `paths` alias. No relative import may land
nowhere either way, or on a JS file beside its TS source (`./x.js` or `./lib`
reaching `x.js` or `lib/index.js` with `x.ts` or `lib/index.ts` beside it: an
in-place build). A plain `.js` file with no TS source beside it counts as
neither. Under `--metro` and `--mainFields`, an extensionless or directory
import their resolver lands on a `.ts` itself counts as neither. `.ts` files
importing `./x.ts` keep Node's resolution. Otherwise an import that would
resolve under it fails, naming the file and `--typescript`
([`stasis github-bundle`](github-bundle.md) builds with it instead).

It applies tsconfig `compilerOptions.paths` (`"@/*": ["./src/*"]`, against
`baseUrl`, `extends` followed) to bare and `#` specifiers nothing else
resolves, an extensionless target completing as in tsc (`.ts`, `.tsx`, `.js`,
`.jsx`, then `index`). A `#` specifier (`"#/*": ["./src/*"]`) that Node's
`package.json` `imports` resolution misses takes `paths` first, as tsc and Next
do, then its `imports` target completed as above. The tsconfig is
`--tsconfig`'s, else the `tsconfig.json`, if any, beside the importing file's
`package.json`: in a monorepo (a
`pnpm-workspace.yaml` or `package.json` `workspaces` at or above the cwd) the
nearest named `package.json` at or above the file, else the nearest named one
at or above the cwd. Never for a file in `node_modules`, and no lookup walks
through one.

Combines with `--jsx`, `--flow`, `--conditions`, `--mainFields` and `--metro`,
not with `--metro-resolver`.

```sh
stasis bundle --typescript src/index.ts
stasis bundle --typescript --tsconfig=tsconfig.build.json src/index.ts
```

## JSX and Flow

`--jsx` parses JSX in `.js`/`.cjs`/`.mjs` files; `.jsx`/`.tsx` files need no
flag, and JSX in TS must be in a `.tsx` file. The source is stored verbatim,
for `stasis build --loader=.js:jsx` (see [build](build.md#jsx-in-jsts)).

`--flow` strips Flow types from `.js`/`.cjs`/`.mjs`/`.jsx` files for the scan;
the original bytes are stored.

- A file with `@flow` anywhere in it is stripped even where oxc parses it, and
  syntax both Flow and JS can read is Flow's (`require<T>('./x')` is a call).
- Any other file is stripped only where oxc can't parse it, and such syntax is
  JS's (`a < b > (c)` compares).

It uses stasis's own `flow-remove-types`, never the project's, and removes
types only: Flow syntax that compiles to code (`component` and `hook`
declarations, `enum`s, `match`) doesn't parse, except in React Native's own
files, which are lowered first. It combines with `--jsx`, `--conditions` and
`--mainFields`.

A file the scanner can't parse fails the bundle (`JS bundle would be broken at
load time`), however it is reached, even by an import inside a function.

## Defines (`--define`)

`--define=KEY=VALUE` gives a global its value in the build; the scan leaves out
imports only in code that value keeps from running:

```sh
stasis bundle --define=__DEV__=false --define=process.env.NODE_ENV='"production"' index.js
```

So `if (__DEV__) require('./devtools')` reaches nothing, and a package
picking its build by `process.env.NODE_ENV === 'production'`, as React does,
only its production build.

- KEY is an identifier or a dotted path of them, matched as written (not
  `process.env['NODE_ENV']` or `process.env?.NODE_ENV`). VALUE is JSON: a
  string, quoted (`'"production"'` in a shell), a number, `true`, `false` or
  `null`.
- Left out is the side of an `if`/`else` or `?:`, or the right of `&&` or `||`,
  that a test folded to a constant keeps from running. A test folds if built of
  the defined names, literals, `!`, `void 0`, `===`, `!==`, `==`, `!=`, and
  `typeof` compared with a string other than `'object'` or `'symbol'`; any
  other (`debug && __DEV__`, a call, `??`) keeps both sides. A static `import`
  is always followed.
- The define doesn't apply in a file that binds the name itself
  (`const __DEV__`, a parameter, an import, `const process`) or writes to it
  (`process.env.NODE_ENV = ...`, `process.env = {}`). A TypeScript
  `declare const` binds nothing.

`--metro` defines `__DEV__` as `false` and `process.env.NODE_ENV` as
`"production"`, as Metro's release build inlines them. A define for either, by
flag or config, replaces its default, the other keeping its own; neither can be
left undefined. The scan folds only tests Metro also folds, so the bundle
carries every file Metro's graph holds. A name a Babel plugin of the project
inlines (`babel-plugin-transform-define`, Expo's `process.env.EXPO_OS`) can be
defined too; defining one the build doesn't inline leaves out files Metro still
bundles.

The config's top-level `define` (a `K=V` string or an array of them) gives
every JS entry, named in `entries` or not, the same defines. No entry may then
set its own (the config is refused), nor may `--define` be given:

```json
{ "define": ["__DEV__=false", "process.env.NODE_ENV=\"production\""], "entries": { "index.js": { "metro": true, "platforms": ["ios"] }, "cli.js": {} } }
```

The config's
[`production: true`](file-formats.md#production-builds-production) defines
`__DEV__` as `false` and `process.env.NODE_ENV` as `"production"` for every JS
entry, beneath any other define, as `--metro` defines them: a define of either
name, by `--define`, the config's `define` or an entry's, replaces that one
alone, and one of another name is kept beside them. Unlike the config's
`define`, it leaves `--define` and an entry's own `define` allowed.

A bundle built with defines holds only what those values run: where they
don't hold (a dev build against a release bundle, `stasis run --bundle=load`
under another `NODE_ENV`), importing a file it left out fails.

## Stylesheets (CSS)

A `.css` file is code, of format `css`, needing no `--resources` entry; its
imports are followed as webpack's css-loader follows them. It may also be an
entry of a JS bundle (`stasis bundle src/styles.css`).

```css
@import "tailwindcss";               /* the package's `style` export: its index.css */
@import "./theme.css" layer(theme);
.logo { background: url(./logo.svg); }
.button { composes: base from "./base.module.css"; }
```

- Its imports, read from CSS tokens: each `@import`, each `url()` and each
  string of an `image-set()` in a declaration, and a CSS module's
  `composes: … from` and `@value … from`. A `url()` in an at-rule's prelude
  (`@supports`, `@namespace`) is not one.
- An `@import`, `composes` or `@value` resolves relative to the stylesheet
  first, then as a package: by the `style` condition of its `exports`, else its
  `css`, `style` or `main` field, `.css` tried after the name; `~pkg/x.css` is
  the package's only. A `url()` resolves as written, relative first, then by a
  package's `asset` condition.
- A URL's query and fragment are dropped (`font.woff2?v=1#iefix`) and its path
  URL-decoded, reserved characters too (`hash%23mark.svg` names
  `hash#mark.svg`). Not imports:
  `data:` and other schemes, `//cdn…`, `#id`, and a path from the site's root
  (`/grid.svg`, from Next's `public`: name it in
  [`extra`](file-formats.md#stasisconfigjson)).
- A miss, or an image or font `--resources` doesn't carry, fails the build
  where the stylesheet is linked eagerly (see [Resolution](#resolution)), and
  is a warning past an `import()`.
- A stylesheet that isn't UTF-8 fails as one that doesn't parse.
- A preprocessor's stylesheet (`.scss`, `.less`) isn't code: a resource where
  `--resources` names it, its imports not followed. Nor are a PostCSS plugin's
  at-rules (Tailwind's `@config`, `@plugin`, `@source`, `@reference`): name the
  files they read in [`extra`](file-formats.md#stasisconfigjson).
- `stasis build` builds them with esbuild's `css` loader (see
  [build](build.md#scope-and-language)).

A lockfile or bundle an older stasis wrote may record a stylesheet as a
`resource`; a `frozen` run or build is held to that format, so write it anew.

## MDX

A `.mdx` file is code, of format `mdx`, needing no `--resources` entry: its
ESM imports are followed as an ES module's. It may be an entry
(`stasis bundle content/index.mdx`), and a
[Next.js app](#nextjs-apps-nextconfig) takes its MDX pages and nextra's content
as entries.

- Its ESM is found as `@mdx-js/mdx` with `remark-frontmatter` and `remark-gfm`
  (nextra's setup) finds it: a block opening with `import ` or `export ` at a
  line's start, outside containers, frontmatter, code fences, `{…}`
  expressions and JSX tags, that continues no paragraph. It runs to a blank
  line, or past one while its code is unfinished. Without `remark-gfm`, an
  `import` line directly under a table is prose to the compiler.
- ESM that doesn't parse, or holds a statement other than an import or export
  (a paragraph opening "import the package…"), fails as a file that doesn't
  parse, as it fails the compiler.
- The imports the compiler adds (`react/jsx-runtime`, `mdx-components`) aren't
  followed, nor an `import()` in an expression, nor an image a remark plugin
  imports.
- Node can't import one: `stasis run --bundle=load` and `stasis build` refuse
  it. The bundler plugins ([`@exodus/stasis-plugins`](../stasis-plugins))
  leave it to the build's MDX loader, as before: a resource where `resources`
  names `mdx`.

A lockfile or bundle an older stasis wrote may record an MDX document as a
`resource`; a `frozen` run or build is held to that format, so write it anew.

## Resources and manifests

A reached file that isn't code (an imported `.png`, `.svg` or font; a
stylesheet [is code](#stylesheets-css)) fails the build unless `--resources`
names its bare extension or extensionless filename (`png,svg,LICENSE`); it is
then carried as a resource with its import edges (see
[build](build.md#non-code-assets---resources) and
[file formats](file-formats.md#resources-in-the-bundle)). The list defaults to
the `resources` of [`stasis.config.json`](file-formats.md#stasisconfigjson):
the one at the bundle's root, as `stasis run` reads it, or the cwd's under
`--mainFields`/`--metro`. `--resources` replaces it rather than adding to it.

`--package-json` also bundles each bundled module's `package.json`, a
nearer one inside a bundled file's package (an `esm/package.json`'s
`{"type":"module"}`), and that of a directory an import names whose fields
pick a bundled file (`react-remove-scroll-bar/constants`, a package mapping no
`exports`, by `constants/package.json`'s `main`), reached or not, for
`stasis run --bundle=load`, `stasis prune` and a build's own resolution
(`next build`'s under [`--next`](#nextjs-toolchain---next)) to read; not one no import
goes through. `"packageJSON": true` in
[`stasis.config.json`](file-formats.md#stasisconfigjson) sets it for every JS
build.

## Files packages read at runtime

Some packages read files by a path no import spells. Where the bundle reaches
such a package's reading module, the files are carried too: a `.json` as JSON,
anything else as a resource (`stasis/src/package-rules.js`). This applies to
`--mainFields`, `--metro`, [`stasis github-bundle`](github-bundle.md) and the
vfs API as well. Where stasis can't tell the files, it warns: list them in
[`extra`](file-formats.md#stasisconfigjson).

- **drizzle-orm**: `migrate(db, { migrationsFolder })` reads `meta/_journal.json`
  and the `<tag>.sql` files it names (before 1.0), or each `<name>/migration.sql`
  (1.0). The folder is read from the bundled source when it is a string, or is
  built from `join()`/`resolve()`, `__dirname`, `import.meta.dirname`,
  `process.cwd()`, `fileURLToPath(new URL(..., import.meta.url))`, that URL's
  `.pathname`, or a `const` of these. A relative path is taken from the
  directory of the package that sets it.

## Other languages

`stasis bundle` also builds bundles from `.sol`, `.php`, `.sh`/`.bash`, `.rs`
and `.teal` entries (see
[file formats](file-formats.md#source-language-bundles-solidity--php--bash--rust--teal)),
one language per invocation, except JS, Solidity and Rust, in any mix. Their
entries, given together (`stasis bundle src/index.js src/Token.sol`) or by
[entries](#entry-options-stasisconfigjson), are built apart and merged, their
paths relative to the same root (at the cwd); a directory entry is Solidity's.
A single-language flag (`--conditions`, `--mapping`, `--cargo-features`) is
refused: set it per entry. `--lockfile` is the union's. `--deptree` builds JS and
Solidity entries of one JS lockfile's tree; Rust ones beside them need
[`lockfiles`](github-bundle.md#several-lockfiles-lockfiles) naming each tree,
each entry built of the tree that installs it.

```sh
stasis bundle [--deptree] [--mapping=path/to/remappings(.txt|.toml)] [--manifests] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/(file.sol|dir) ...
stasis bundle [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.php ...
stasis bundle [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.(sh|bash) ...
stasis bundle [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.teal ...
stasis bundle [--deptree] [--cargo] [--cargo-features=a,b,pkg/c] [--cargo-no-default-features] [--cargo-all-features] [--cargo-workspace] [--cargo-target=(triple|host)] [--cargo-manifests] [--lockfile=path/to/stasis.lock.json] [--lockfile-only] [--add] [--format=(br|tgz)] [--output=(path|-)] path/to/file.rs ...
```

A Solidity directory entry stands for every `.sol` file under it
(`stasis bundle src test script` covers what `forge build` compiles,
`stasis bundle contracts` what Hardhat does). Imports resolve through the
remappings `forge build` uses, else a root `remappings.txt`, then
`node_modules` by file path; they must reach a `.sol` file inside the project,
and a dependency's only other dependencies' files.

#### Foundry scripts and tests

A `.s.sol` file, a Foundry script (`forge script`), and a `.t.sol` file, a test
(`forge test`), are never deployed, though each imports what it deploys or
tests. Where no [`reason`](#entry-reasons) is set, each file is named by its own
name and by every file that reaches it, along the imports: what a script
reaches is `bundle:build`'s and what a test reaches `bundle:test`'s, as a
`"reason": "build"` or `"test"` entry's would be, and what any other `.sol` file
reaches is `bundle`'s, a script or test too. So with `script/Deploy.s.sol`
importing `src/A.sol`, which imports `src/B.sol`, all three are `bundle:build`'s
and `A.sol` and `B.sol` are `bundle`'s too; were `B.sol` a `B.s.sol`, it would
be both all the same, as a plain file reaches it. `stasis bundle src test
script` tells the deployed contracts (`bundle`, and `bundle:build` and
`bundle:test` where the scripts and tests reach them) from the scripts and tests
no plain file imports (`bundle:build` or `bundle:test` alone). forge-std's
`Script.sol` and `Test.sol` are plain files, so they are `bundle`'s too. A
manifest (`--manifests`) is each consumer's whose file it scopes. A `reason` set
in [`entries`](#entry-options-stasisconfigjson) is the whole tree's, no file
being named by its name: `{ "script/Deploy.s.sol": { "reason": "build" } }` puts
everything the script reaches under `bundle:build` alone, and
`{ "test": { "reason": "tool" } }` the tests' under `bundle:tool`.

| Flag | Meaning |
| - | - |
| `--mapping=path` | Solidity: take exactly the remappings that one file lists instead. |
| `--manifests` | Solidity: also carry `foundry.toml`, `remappings.txt`, `foundry.lock`, `soldeer.lock`, `.gitmodules` and `package.json` of the project and its bundled dependencies, as written, including any RPC/Etherscan keys and URL credentials in them. |
| `--cargo` | Rust: take the feature and dependency resolution from `cargo metadata`. It runs cargo, so only on a project you trust. |
| `--cargo-features=a,b,pkg/c`, `--cargo-no-default-features`, `--cargo-all-features` | Rust: cargo's `--features`, `--no-default-features` and `--all-features` for the entries' packages. |
| `--cargo-workspace` | Rust: resolve features for every workspace member, as `cargo build --workspace` does, not only for the entries' packages: a member turns on its dependencies' features even where no entry is its. |
| `--cargo-target=(triple\|host)` | Rust: ask rustc for the target's cfgs, so `#[cfg(unix)]`-style code for other targets stays out too; otherwise it is all kept. |
| `--cargo-manifests` | Rust: also bundle each bundled package's `Cargo.toml` and build script (a vendored crate's `.cargo-checksum.json` too), the workspace `Cargo.toml`, `Cargo.lock` and cargo configs, as written, including any tokens and URL credentials in them. |

A Rust bundle resolves Cargo features as `cargo build` of the entries'
packages would (`cargo build --workspace` with `--cargo-workspace`), leaving
out `#[cfg(feature = ...)]` code that is off; a `Cargo.lock` older than
version 3 stops the build.

## `stasis add`

```sh
stasis add [--lockfile-only] path/to/(file|dir) ...
```

`stasis add` adds the listed files to the project's bundle(s) as they are,
with no dependency resolution. The bundles and resource allowlist come from
`stasis.config.json`, which is required (`bundleFile`, `format`,
`resourcesBundleFile`, `resources`, `brotliQuality`, all optional); without
`bundleFile`, the bundle is found as a [run finds it](file-formats.md#discovery).
A [`.stasis.tgz`](file-formats.md#stasistgz) bundle is read and written like a
`stasis.code.br`. What it adds, and what the bundles and lockfile already
carry, are held to its
[allowed and disallowed paths and modules](file-formats.md#allowed-and-disallowed-paths-and-modules).

A `stasis.lock.json` there is added to as the bundles are (`add`): a file it
records must be the one added. With none, none is written. `--lockfile-only`
writes only the lockfile: the existing one, added to, else one attesting the
bundles as the add leaves them. What they record of a dependency's
[`integrity` and `patch`](file-formats.md#stasiscodebr) is checked against how
it is installed and against each other, a split bundle's untouched half
included. `stasis-core add` is the same without reading the package manager's
install record or a `.stasis.tgz`.

A directory expands to every file under it, minus:

- dotfiles, and everything under a dot-directory (`.env`, `.git/`, ...), not
  counted as skipped;
- files under an `example`/`examples`, `__tests__`, `__mocks__`, `jest` or
  Apple prebuilt slice (`ios-arm64`, ...) directory below the named root
  (`stasis add src/examples` takes its files);
- type declarations (`.d.ts`, `.d.mts`, `.d.cts`), `*.env` files, stasis's own
  artifacts (`stasis.lock.json`, `*.stasis.lock.json`, `*stasis*.br`, `stasis.tgz`,
  `*.stasis.tgz`) and the
  bundles this run writes to;
- what a native walk leaves out: `*.md`, `*.log`, `*.map`, `*.flow` and
  `*.swiftdoc` files (and `*.bat` off Windows), `LICENSE`/`LICENCE`/
  `THIRD-PARTY-LICENSES`, `yarn.lock`, and tool configs such as `.prettierrc`,
  `.flowconfig`, `.editorconfig`, `circle.yml` and `gradle-wrapper.properties`.

Skipped files are counted in the summary. A file named directly is always
taken; a non-code one needs its extension or extensionless filename
(`LICENSE`) in `resources`.

```sh
stasis add a.js icon.svg     # these two files
stasis add src assets        # every file under them, minus the set above
stasis add src src/README.md # the README too, named
```

To add files on every `stasis run` and `stasis bundle`, list them in
[`extra`](file-formats.md#stasisconfigjson), with globs and `!` exclusions:
`"extra": ["a.js", "b/", "c/*.png", "!b/tmp"]`.
