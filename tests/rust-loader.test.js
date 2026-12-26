import { test } from 'node:test'

import { createCargoContext, evalCfg, parseCargoManifest } from '../stasis/src/loaders/cargo.js'
import {
  buildModuleTrees,
  buildRustTree,
  collectRustFilesFromDisk,
  crateRoots,
  getModuleDir,
  lexRust,
  parseUseTree,
  resolveExplicitModPath,
  resolveModDecl,
  resolveModPath,
  resolveVendoredCrate,
  scanRustItems,
} from '../stasis/src/loaders/rust.js'
import { fixturePath } from './files.helper.js'
import { rustFixture } from './rust-fixtures.helper.js'
import { captureWarnings } from './warnings.helper.js'

// The `keys` of each item, a row each; the names of mods, macros and definitions; and the paths of refs.
const rows = (items, ...keys) => items.map((item) => keys.map((key) => item[key]))
const names = (items) => items.map((item) => item.name)
const specs = (refs) => refs.map((ref) => ref.spec)

// --- lexing ---

test('lexRust blanks nested block comments as one comment', (t) => {
  const src = 'a /* x /* y */ mod ghost; */ b\nmod real;\n'
  const { code } = lexRust(src)
  t.assert.equal(code.length, src.length)
  t.assert.equal(code.replaceAll(/ +/gu, ' '), 'a b\nmod real;\n')
})

test('lexRust keeps `//` inside a string and ignores `/*` inside a line comment', (t) => {
  const { code, masked } = lexRust('const U: &str = "https://x.y"; mod a;\n// see handlers/* for more\nmod b;\n/// doc */ tail\nmod c;\n')
  t.assert.match(code, /"https:\/\/x\.y"; mod a;/u)
  t.assert.match(masked, /"           "; mod a;/u)
  t.assert.match(code, /\nmod b;\n/u)
  t.assert.match(code, /\nmod c;\n/u)
  t.assert.doesNotMatch(code, /handlers|doc/u)
})

test('lexRust handles raw strings, byte strings, char literals and lifetimes', (t) => {
  const src = "let r = r#\"a // b \"# ; let b = b\"x\"; let q = '\"'; let n = '\\n'; fn f<'a>(x: &'a str) {} mod z;"
  const { code, masked } = lexRust(src)
  t.assert.equal(code, src) // no comments: the code view is untouched
  t.assert.match(masked, /r#"       "#/u) // raw string contents blanked, delimiters kept
  t.assert.match(masked, /b" "/u)
  t.assert.match(masked, /' '; let n = '  '/u) // char literals blanked (a `"` inside one opens no string)
  t.assert.match(masked, /<'a>\(x: &'a str\)/u) // lifetimes untouched
  t.assert.match(masked, /mod z;$/u)
})

test('lexRust keeps UTF-16 offsets aligned across astral chars in strings and comments', (t) => {
  // An emoji is two UTF-16 units: blanking it as one space would shift every later offset.
  const src = 'const S: &str = "😀 smile"; // 🎉\nuse serde::Serialize;\n#[path = "x.rs"]\nmod m;\n'
  const { code, masked } = lexRust(src)
  t.assert.equal(code.length, src.length)
  t.assert.equal(masked.length, src.length)
  t.assert.match(masked, /"        "; {6}\nuse serde::Serialize;/u)
  const { refs, mods } = scanRustItems(src)
  t.assert.deepStrictEqual(specs(refs), ['serde::Serialize'])
  t.assert.deepStrictEqual(mods[0].paths, [{ path: 'x.rs', cfg: null }])
})

// --- use trees ---

test('parseUseTree flattens brace groups (incl. nested and multi-line) into one path each', (t) => {
  t.assert.deepStrictEqual(specs(parseUseTree(' crate::{a::B, c::D}')), ['crate::a::B', 'crate::c::D'])
  t.assert.deepStrictEqual(specs(parseUseTree('\n  crate::{\n    a::{B, C},\n    d,\n  }')), ['crate::a::B', 'crate::a::C', 'crate::d'])
})

test('parseUseTree handles globs, `self` in a group, `as` renames, leading `::` and raw identifiers', (t) => {
  t.assert.deepStrictEqual(specs(parseUseTree(' a::b::*')), ['a::b'])
  t.assert.deepStrictEqual(specs(parseUseTree(' foo::{self, Bar}')), ['foo', 'foo::Bar'])
  t.assert.deepStrictEqual(specs(parseUseTree(' crate::util::helper as help')), ['crate::util::helper'])
  t.assert.deepStrictEqual(rows(parseUseTree(' ::serde::Serialize'), 'spec', 'absolute'), [['::serde::Serialize', true]])
  t.assert.deepStrictEqual(rows(parseUseTree(' crate::r#type::X'), 'segments'), [[['crate', 'type', 'X']]])
})

// --- cfg predicates ---

// `verdicts`: a predicate -> whether it holds, null where that is not decided.
const decides = (t, verdicts, env) => {
  for (const [cfg, verdict] of Object.entries(verdicts)) t.assert.equal(evalCfg(cfg, env), verdict, cfg)
}

test('evalCfg decides test/doc-only predicates and leaves target/feature ones unknown', (t) => {
  decides(t, {
    test: false,
    doctest: false,
    doc: false,
    'not(test)': true,
    'all(test, feature = "x")': false,
    'any(test, doc)': false,
    'any(test, feature = "x")': null,
    'all(unix, not(test))': null,
    'not(any(test, feature = "x"))': null,
    unix: null,
    'all()': true,
    'any()': false,
    // The boolean literals (rustc 1.88), and a raw identifier as the name it spells.
    true: true,
    'not(false)': true,
    'all(unix, false)': false,
    'r#test': false,
    'r#true': null, // a cfg named `true`, not the literal
  })
  decides(t, { 'r#unix': true }, { target: new Set(['unix']) })
})

test('evalCfg decides a predicate an unknown leaf repeats in when it holds, or fails, whatever that leaf is', (t) => {
  decides(t, {
    'all(any(test, kani), not(kani))': false,
    'any(unix, not(unix))': true,
    'all(target_os = "linux", not(target_os="linux"))': false,
    'any(all(a, b), all(a, not(b)))': null, // it is `a`
    'all(unix, windows)': null, // two leaves, each once: left to the ranking (cfgExclusive)
  })
  decides(t, { 'all(feature = "x", not(feature = "x"), kani)': false }, { features: null })
  // zerocopy's case: `compatibility` never holds.
  const { refs } = scanRustItems('#[cfg(any(test, kani))]\nmod tests {\n    #[cfg(not(kani))]\n    mod compatibility {\n        pub(super) use rand::Rng;\n    }\n    use proptest::prelude::*;\n}\n')
  t.assert.deepStrictEqual(specs(refs), ['proptest::prelude']) // under kani, which may be set
})

test('evalCfg decides target predicates against a target cfg set, profile and custom ones never', (t) => {
  const target = new Set(['unix', 'target_os="linux"', 'target_family="unix"', 'target_arch="x86_64"', 'target_pointer_width="64"', 'target_feature="sse2"', 'target_has_atomic="64"', 'debug_assertions', 'panic="unwind"'])
  decides(t, {
    unix: true,
    windows: false,
    'target_os = "linux"': true,
    'target_os="macos"': false,
    'all(unix, target_pointer_width = "64")': true,
    'any(windows, target_arch = "aarch64")': false,
    'not(target_os = "windows")': true,
    'all(unix, feature = "std")': null, // no feature set
    // Target features are the build's to add (`-C target-cpu=native`) or take away (`-C target-feature=-crt-static`),
    // and a stable rustc never prints `target_thread_local`.
    'target_feature = "sse2"': null,
    'target_feature = "avx2"': null,
    'not(target_feature = "avx2")': null,
    target_thread_local: null,
    // Profile cfgs are printed by rustc but set by the build; custom cfgs are anyone's.
    debug_assertions: null,
    'panic = "unwind"': null,
    loom: null,
  }, { target })
  decides(t, { 'all(unix, feature = "std")': false }, { target, features: new Set() })
  decides(t, { 'target_os = "linux"': null }) // no target
})

// --- item scanning ---

test('scanRustItems finds external mod declarations (incl. pub / pub(crate)) and skips inline ones', (t) => {
  const { mods } = scanRustItems('mod foo;\npub mod bar;\npub(crate) mod baz;\nmod inline {\n    pub fn x() {}\n}\nmod real;\n')
  t.assert.deepStrictEqual(names(mods), ['foo', 'bar', 'baz', 'real'])
})

test('scanRustItems matches a mod with its attribute on the same line', (t) => {
  const { mods } = scanRustItems('#[macro_use] mod macros;\n#[cfg(unix)] mod unix;\n#[doc(hidden)] pub mod hidden;\n')
  t.assert.deepStrictEqual(rows(mods, 'name', 'conditional'), [['macros', false], ['unix', true], ['hidden', false]])
})

test('scanRustItems ignores commented-out declarations and `mod` inside strings', (t) => {
  const { mods, refs } = scanRustItems('/*\nmod blockgone;\n*/\n// mod linegone;\n// use crate::gone::X;\nconst S: &str = "mod strgone;";\nmod real;\nuse crate::foo::Y;\n')
  t.assert.deepStrictEqual(names(mods), ['real'])
  t.assert.deepStrictEqual(specs(refs), ['crate::foo::Y'])
})

test('scanRustItems records an external mod declared inside inline modules with its inline path, and the directories those stand for', (t) => {
  const { mods } = scanRustItems('mod outer {\n    pub mod inner;\n    mod deep {\n        mod leaf;\n    }\n}\nmod top;\n')
  t.assert.deepStrictEqual(rows(mods, 'name', 'inlinePath', 'inlineDirs'), [['inner', ['outer'], ['outer']], ['leaf', ['outer', 'deep'], ['outer', 'deep']], ['top', [], []]])
  // solana-program's case: `#[path = ""]` puts account_keys.rs beside the file; another path names the directory instead of the module.
  const solana = scanRustItems('#[cfg(not(target_os = "solana"))]\n#[path = ""]\nmod non_bpf_modules {\n    mod account_keys;\n    #[path = "thread_files"]\n    mod thread { mod local_data; }\n}\n')
  t.assert.deepStrictEqual(rows(solana.mods, 'name', 'inlinePath', 'inlineDirs'), [
    ['account_keys', ['non_bpf_modules'], ['']],
    ['local_data', ['non_bpf_modules', 'thread'], ['', 'thread_files']],
  ])
})

test('scanRustItems extracts #[path] and #[cfg_attr(…, path)] targets', (t) => {
  const { mods } = scanRustItems([
    '#[doc(hidden)]', '#[path = "private/mod.rs"]', 'pub mod __private;',
    '#[cfg_attr(unix, path = "sys/unix.rs")]', '#[cfg_attr(all(windows, not(target_env = "msvc")), path = "sys/win.rs")]', 'mod sys;',
  ].join('\n'))
  t.assert.deepStrictEqual(rows(mods, 'conditional', 'paths'), [
    [false, [{ path: 'private/mod.rs', cfg: null }]],
    // Only the module's file varies.
    [false, [{ path: 'sys/unix.rs', cfg: 'unix' }, { path: 'sys/win.rs', cfg: 'all(windows, not(target_env = "msvc"))' }]],
  ])
})

test('scanRustItems collects use paths (flattened), expression paths, and their inline module', (t) => {
  const { refs } = scanRustItems('use crate::{a::B, c::D};\nfn f() { let _ = crate::e::run(); super::g(); }\nmod tests {\n    use super::*;\n}\n')
  t.assert.deepStrictEqual(rows(refs, 'spec', 'inlinePath', 'fromUse'), [
    ['crate::a::B', [], true],
    ['crate::c::D', [], true],
    ['super', ['tests'], true],
    ['crate::e::run', [], false],
    ['super::g', [], false],
  ])
})

test('scanRustItems does not re-scan a use item as expression paths', (t) => {
  // `parse::Parse` inside the group is syn's module, not a local one; only the tree parser sees it.
  t.assert.deepStrictEqual(specs(scanRustItems('use syn::{parse::Parse, Ident};\n').refs), ['syn::parse::Parse', 'syn::Ident'])
})

test('scanRustItems takes `use` for an import only when a use tree follows it', (t) => {
  // None of these imports anything: syn's `Token![use]`, serde_derive's `use #path` in a quote!, a macro_rules!
  // template interpolating a metavariable.
  const { refs, imports, bindings } = scanRustItems([
    'fn parse(input: ParseStream) -> Result<Self> {',
    '    if input.peek(Token![use]) { let precise_capture_begin = input.parse::<Token![use]>()?; }',
    '    Ok(true)',
    '}',
    'fn wrap(path: &Path) -> TokenStream { quote! { use #path as _serde; #[allow(unused)] use _serde::__private::Ok; } }',
    'macro_rules! m { ($m:ident, $trait:ident) => { use $m::Thing; use $crate::real::Item; use ::libc::c_int; $trait::fmt(self); $crate::util::go(); } }',
    'pub use crate::{r#ref::*, split_at::SplitAt};', // zerocopy's case: a raw identifier is no interpolation
    'use std::io::{self, Read};',
  ].join('\n'))
  t.assert.deepStrictEqual(specs(refs.filter((r) => r.fromUse)), ['crate::real::Item', '::libc::c_int', 'crate::ref', 'crate::split_at::SplitAt', 'std::io', 'std::io::Read'])
  t.assert.deepStrictEqual(specs(refs.filter((r) => !r.fromUse)), ['crate::util::go']) // `$trait::fmt` is a metavariable's
  t.assert.deepStrictEqual(imports.map((im) => im.binding), ['Item', 'c_int', null, 'SplitAt', 'io', 'Read'])
  t.assert.deepStrictEqual([...bindings], ['Item', 'c_int', 'SplitAt', 'io', 'Read'])
})

test('scanRustItems finds `extern crate`, with an `as` alias', (t) => {
  const { externCrates } = scanRustItems('extern crate alpha as a;\npub extern crate beta;\nextern "C" { fn c(); }\n')
  t.assert.deepStrictEqual(names(externCrates), ['alpha', 'beta'])
})

test('scanRustItems reports the names a file\'s use items and extern-crate aliases bind, not a crate imported under its own name', (t) => {
  const { bindings } = scanRustItems('use std::io;\nuse crate::{config::Config, util::helper as help};\nuse foo::*;\nuse bar::_x as _;\nextern crate alpha as a;\nuse serde_json;\nuse rand::{self, Rng};\nuse tokio as tk;\n')
  // `serde_json` and `rand` name the crates themselves; `tk` is an alias for one (so `tk::…` is not a crate lookup)
  t.assert.deepStrictEqual([...bindings].toSorted(), ['Config', 'Rng', 'a', 'help', 'io', 'tk'])
})

test('scanRustItems records use imports with their visibility, macro_rules! definitions and inline modules', (t) => {
  const items = scanRustItems(`
    pub mod __private {
        pub use serde_core as serde;
        use secret::Thing;
        pub(super) use crate::x::Y;
        pub(in crate::__private) use crate::x::Z;
    }
    pub use external::*;
    pub(crate) use crate::a::{B, c as d};
    pub(self) extern crate serde_core as s;
    extern crate self as me;
    #[macro_export]
    #[doc(hidden)]
    macro_rules! exported { () => {} }
    #[macro_export(local_inner_macros)]
    macro_rules! exported_too { () => {} }
    #[cfg_attr(feature = "std", macro_export)]
    macro_rules! exported_when { () => {} }
    #[cfg_attr(feature = "std", macro_export)]
    #[cfg(not(feature = "std"))]
    macro_rules! never { () => {} }
    macro_rules! local { () => {} }`, { features: new Set(['std']) })
  t.assert.deepStrictEqual(items.imports.map((r) => [r.inlinePath.join('::'), r.segments.join('::'), r.absolute, r.binding, r.glob, r.vis]), [
    ['__private', 'serde_core', false, 'serde', false, 'crate'],
    ['__private', 'secret::Thing', false, 'Thing', false, null],
    ['__private', 'crate::x::Y', false, 'Y', false, 'super'],
    ['__private', 'crate::x::Z', false, 'Z', false, 'in crate::__private'],
    ['', 'external', false, null, true, 'crate'],
    ['', 'crate::a::B', false, 'B', false, 'crate'],
    ['', 'crate::a::c', false, 'd', false, 'crate'],
    ['', 'serde_core', true, 's', false, 'self'], // `extern crate x as y` is `use ::x as y`
    ['', 'crate', false, 'me', false, null], // `extern crate self as me` is `use crate as me`
  ])
  t.assert.deepStrictEqual(rows(items.macros, 'name', 'exported', 'includes'), [['exported', true, []], ['exported_too', true, []], ['exported_when', true, []], ['local', false, []]])
  t.assert.ok(items.macros.every((m) => Number.isInteger(m.offset)) && items.macros[0].offset < items.macros[1].offset)
  t.assert.deepStrictEqual(items.inlineModules, [['__private']])
})

test('scanRustItems leaves template items, `static ref`, fn-body items and template imports out of what a module defines', (t) => {
  const { defined, imports } = scanRustItems([
    'macro_rules! m { () => { pub struct FromTemplate; use $crate::a::*; } }',
    'lazy_static! { static ref TABLE: u8 = 1; }',
    'extern "C" fn cb() { struct Local; fn inner() {} }',
    'extern "C" { pub fn getpid() -> i32; }',
    'pub struct Real;',
  ].join('\n'))
  t.assert.deepStrictEqual(names(defined), ['TABLE', 'cb', 'getpid', 'Real'])
  t.assert.deepStrictEqual(imports.map((im) => [im.segments.join('::'), im.glob, im.macro]), [['crate::a', true, 'macro_rules']]) // recorded, but not as this module's (buildRustTree skips it)
})

test('scanRustItems gates the declarations inside a cfg-gated block or inline module on its cfg', (t) => {
  const src = [
    'cfg_if::cfg_if! {',
    '    if #[cfg(unix)] { #[path = "u.rs"] mod imp; } else if #[cfg(windows)] { mod imp; } else { mod imp; }',
    '}',
    '#[cfg(feature = "std")] mod outer { mod a; #[cfg(unix)] mod b; }',
    'cfg_has_atomic! { mod atomic; }',
    'mod plain;',
  ].join('\n')
  // A later `cfg_if!` branch applies only when the earlier ones' cfgs don't hold.
  t.assert.deepStrictEqual(rows(scanRustItems(src).mods, 'name', 'cfg', 'conditional', 'macro'), [
    ['imp', 'unix', true, 'cfg_if'],
    ['imp', 'all(not(unix), windows)', true, 'cfg_if'],
    ['imp', 'all(not(unix), not(windows))', true, 'cfg_if'],
    ['a', 'feature = "std"', true, null],
    ['b', 'all(feature = "std", unix)', true, null],
    ['atomic', null, true, 'cfg_has_atomic'],
    ['plain', null, false, null],
  ])
  // With the feature on, `outer`'s scope is as firm as none; a dead one skips the whole block.
  const on = scanRustItems(src, { features: new Set(['std']) }).mods.filter((m) => m.inlinePath.length > 0)
  t.assert.deepStrictEqual(rows(on, 'name', 'cfg', 'conditional'), [['a', 'feature = "std"', false], ['b', 'all(feature = "std", unix)', true]])
  t.assert.deepStrictEqual(names(scanRustItems(src, { features: new Set() }).mods), ['imp', 'imp', 'imp', 'atomic', 'plain'])
})

test('scanRustItems keeps a nested cfg_if! chain apart from the chain around it', (t) => {
  const { mods } = scanRustItems('cfg_if! { if #[cfg(unix)] { cfg_if! { if #[cfg(target_os = "linux")] { mod l; } else { mod o; } } mod after; } else { mod w; } }\ncfg_if! { if #[cfg(a)] { mod x; } else { mod y; } }\n')
  t.assert.deepStrictEqual(rows(mods, 'name', 'cfg'), [
    ['l', 'all(unix, target_os = "linux")'],
    ['o', 'all(unix, not(target_os = "linux"))'],
    ['after', 'unix'],
    ['w', 'not(unix)'],
    ['x', 'a'],
    ['y', 'not(a)'],
  ])
})

test('scanRustItems marks #[cfg]-gated modules (and those inside a gated inline module) conditional, with their predicate', (t) => {
  const { mods } = scanRustItems([
    '#[cfg(feature = "x")]', 'mod featured;',
    '#[cfg_attr(feature = "x", allow(unused))]', 'mod not_gated;',
    '#[cfg_attr(feature = "x", cfg(feature = "y"))]', 'mod gated_by_cfg_attr;',
    '#[cfg(not(test))]', 'mod always;',
    '#[cfg(unix)]', '#[cfg(feature = "z")]', 'mod both;',
    'mod real;',
    '#[cfg(unix)]', 'mod sys {', '    mod imp;', '}',
  ].join('\n'))
  t.assert.deepStrictEqual(rows(mods, 'name', 'cfg', 'conditional'), [
    ['featured', 'feature = "x"', true],
    ['not_gated', null, false], // a cfg_attr applying a non-cfg attribute gates nothing
    ['gated_by_cfg_attr', 'any(not(feature = "x"), feature = "y")', true], // on y only when x holds
    ['always', 'not(test)', false], // decidable: always built
    ['both', 'all(unix, feature = "z")', true],
    ['real', null, false],
    ['imp', 'unix', true], // gated by the inline module it sits in
  ])
  // With x off the cfg_attr never applies its cfg, so the module is unconditional; with x on and y off it is dead.
  const src = '#[cfg_attr(feature = "x", cfg(feature = "y"))]\nmod m;\n'
  t.assert.deepStrictEqual(rows(scanRustItems(src, { features: new Set() }).mods, 'name', 'conditional'), [['m', false]])
  t.assert.deepStrictEqual(scanRustItems(src, { features: new Set(['x']) }).mods, [])
})

test('scanRustItems marks a mod inside a macro invocation body conditional (cfg_if!, generate_guide!, macro_rules!)', (t) => {
  const { mods } = scanRustItems([
    'cfg_if::cfg_if! {', '    if #[cfg(unix)] {', '        mod imp_unix;', '    } else {', '        mod imp_other;', '    }', '}',
    'generate_guide! {', '    pub mod guide {', '        @code pub mod feature_flags;', '        pub mod serde_as;', '    }', '}',
    'macro_rules! templated { () => { mod from_template; }; }',
    'let x = !flag; if !(a || b) { mod not_a_macro; }',
    'mod real;',
  ].join('\n'))
  t.assert.deepStrictEqual(rows(mods, 'name', 'inlinePath', 'conditional'), [
    ['imp_unix', [], true],
    ['imp_other', [], true],
    ['feature_flags', ['guide'], true], // the macro's `pub mod guide {` still nests like an inline module
    ['serde_as', ['guide'], true],
    ['from_template', [], true],
    ['not_a_macro', [], false], // a unary `!` is not a macro invocation
    ['real', [], false],
  ])
})

test('scanRustItems drops target-gated items and cfg_attr path variants for another target', (t) => {
  const src = [
    '#[cfg(windows)]', 'mod win;',
    '#[cfg(unix)]', 'mod nix;',
    '#[cfg_attr(unix, path = "sys/unix.rs")]', '#[cfg_attr(windows, path = "sys/windows.rs")]', 'mod sys;',
    '#[cfg(target_os = "linux")] use libc::epoll_create1;',
    '#[cfg(target_os = "macos")] use libc::kqueue;',
    'mod plain;',
  ].join('\n')
  const { mods, refs } = scanRustItems(src, { target: new Set(['unix', 'target_os="linux"', 'target_family="unix"']) })
  t.assert.deepStrictEqual(rows(mods, 'name', 'conditional', 'paths'), [
    ['nix', false, []], // decidably on: as firm as no cfg
    ['sys', false, [{ path: 'sys/unix.rs', cfg: null }]], // the variant that holds is the `#[path]`
    ['plain', false, []],
  ])
  t.assert.deepStrictEqual(specs(refs), ['libc::epoll_create1'])
  t.assert.deepStrictEqual(rows(scanRustItems(src).mods, 'name', 'conditional'), [['win', true], ['nix', true], ['sys', false], ['plain', false]]) // no target: undecided
})

test('scanRustItems keeps a file whose macro body holds a false inner #![cfg]', (t) => {
  t.assert.deepStrictEqual(names(scanRustItems('m!(\n    #![cfg(test)]\n    mod x;\n);\nmod real;\n').mods), ['x', 'real'])
})

test('scanRustItems skips test/doc-only items whole: their mods, uses and paths are never recorded', (t) => {
  const { mods, refs, externCrates } = scanRustItems([
    '#[cfg(test)]', 'mod tests;',
    '#[cfg(test)]', 'mod prop {', '    use proptest::prelude::*;', '    mod strategies;', '    #[test] fn t() { crate::real::go(); }', '}',
    '#[test]', 'fn smoke() { quickcheck::quickcheck(real::go as fn()); }',
    '#[cfg(doc)]', 'pub mod doc_only;',
    '#[cfg(test)] extern crate serde_test;',
    '#[cfg(test)] use std::collections::HashMap;',
    '#[cfg(all(test, unix))]', 'const X: u8 = 1;',
    'mod real;',
    'fn keep() { real::go(); }',
  ].join('\n'))
  t.assert.deepStrictEqual(names(mods), ['real'])
  t.assert.deepStrictEqual(specs(refs), ['real::go'])
  t.assert.deepStrictEqual(externCrates, [])
})

test('scanRustItems compiles a test target with cfg(test): #[test] fns and #[cfg(test)] items are live', (t) => {
  const src = '#[cfg(test)]\nmod helpers;\n#[test]\nfn t() { quickcheck::quickcheck(1); }\n'
  t.assert.deepStrictEqual(scanRustItems(src).mods, [])
  const { mods, refs } = scanRustItems(src, { test: true })
  t.assert.deepStrictEqual(rows(mods, 'name', 'conditional'), [['helpers', false]])
  t.assert.deepStrictEqual(specs(refs), ['quickcheck::quickcheck'])
})

test('scanRustItems skips a dead field, variant, tuple field or match arm without running past its enclosing block', (t) => {
  const { mods } = scanRustItems([
    'pub struct Config {', '    #[cfg(feature = "tls")]', '    tls: bool,', '    pub name: String,', '}', 'pub mod client;',
    'mod imp {', '    pub struct Inner {', '        #[cfg(feature = "tls")]', '        tls: bool', '    }', '    pub mod server;', '}',
    'pub enum Kind { A, #[cfg(feature = "tls")] Secure(u8, u8), C }', 'mod after_enum;',
    'pub struct Tuple(#[cfg(feature = "tls")] u8, pub u16);', 'mod after_tuple;',
    'fn pick(n: u8) -> u8 { match n { #[cfg(feature = "tls")] 1 => { 10 } _ => 0 } }', 'mod after_fn;',
    '#[cfg(feature = "tls")] fn tls_only() { client::connect() }', 'mod last;',
  ].join('\n'), { features: new Set() })
  t.assert.deepStrictEqual(mods.map((m) => [...m.inlinePath, m.name].join('::')), ['client', 'imp::server', 'after_enum', 'after_tuple', 'after_fn', 'last'])
})

test('scanRustItems skips a dead item that starts with no word: a block, a pattern arm, a tuple type, a `*` statement', (t) => {
  const { mods, refs } = scanRustItems(`
    fn f(x: &str) -> String {
        #[cfg(feature = "std")]
        { std_only::init(); }
        #[cfg(feature = "std")]
        *counter::GLOBAL.lock() += 1;
        match x {
            #[cfg(feature = "json")]
            "json" => serde_json::to_string(x).unwrap(),
            #[cfg(feature = "yaml")]
            &"yaml" => serde_yaml::to_string(x).unwrap(),
            #[cfg(feature = "pair")]
            (a, b) => pair::join(a, b),
            #[cfg(feature = "slice")]
            [first, ..] => slice::first(first),
            #[cfg(feature = "num")]
            1 => num::one(),
            _ => live::fallback(x),
        }
    }
    struct Tuple(#[cfg(feature = "pair")] (A, pair::B), live::C);
    mod after;`, { features: new Set() })
  t.assert.deepStrictEqual(names(mods), ['after'])
  t.assert.deepStrictEqual(specs(refs).toSorted(), ['live::C', 'live::fallback'])
})

test('scanRustItems skips a dead item whole whatever commas its generics or where clause hold, and a dead field through its generic type', (t) => {
  const { mods, refs } = scanRustItems(`
    #[cfg(feature = "serde")]
    fn deser<'de, D>(d: D) -> Result<UniformInt<u32>, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let s = <UniformInt<u32> as serde::Deserialize>::deserialize(d)?;
    }
    #[cfg(feature = "serde")]
    impl<'de, A: Array> Deserialize<'de> for SmallVec<A> { fn f() { use serde::de::Error; } }
    #[cfg(all(tokio_unstable, feature = "tracing"))]
    pub struct Builder<'a, T> { builder: super::Builder<'a>, x: T }
    pub struct Live {
        map: HashMap<K, V>,
        #[cfg(feature = "serde")] extra: Option<Box<dyn serde::Serialize>>,
        next: u8,
    }
    mod after;
    fn live() -> Result<(), E> { crate::real::go(); }`, { features: new Set() })
  t.assert.deepStrictEqual(names(mods), ['after'])
  t.assert.deepStrictEqual(specs(refs), ['crate::real::go'])
})

test('scanRustItems skips the else branches of a dead `if`, and takes a bare macro call after a single `:` for one', (t) => {
  const { refs, calls } = scanRustItems(`
    fn f() {
        #[cfg(feature = "never")]
        if a { serde::to_string(); } else if b { serde_json::json!(1); } else { toml::from_str(); }
        let s = S { a:helper!(), b: other!() };
        let p = std::path::Path::new("x");
    }`, { features: new Set() })
  t.assert.deepStrictEqual(refs, [])
  t.assert.deepStrictEqual([...calls.keys()].toSorted(), ['helper', 'other'])
})

test('scanRustItems takes a dead `let` or arm\'s else branches with it, and the branches after a cfg_if! branch that holds', (t) => {
  const { refs, mods } = scanRustItems(`
    fn f() {
      #[cfg(feature = "x")] let v = if a { dead_a::f() } else { dead_b::g() };
      match k {
        #[cfg(feature = "x")] 1 => if a { dead_c::h() } else { dead_d::i() },
        _ => live::j(),
      }
    }
    cfg_if! { if #[cfg(unix)] { mod u; use live_u::X; } else if #[cfg(windows)] { mod w; use dead_w::Y; } else { mod o; use dead_o::Z; } }`,
  { features: new Set(), target: new Set(['unix', 'target_os="linux"', 'target_family="unix"']) })
  t.assert.deepStrictEqual(specs(refs).toSorted(), ['live::j', 'live_u::X'])
  t.assert.deepStrictEqual(names(mods), ['u'])
  // Without a target the branches stay, each under what it means.
  const undecided = scanRustItems('cfg_if! { if #[cfg(unix)] { mod u; } else if #[cfg(windows)] { mod w; } else { mod o; } }')
  t.assert.deepStrictEqual(rows(undecided.mods, 'name', 'cfg'), [['u', 'unix'], ['w', 'all(not(unix), windows)'], ['o', 'all(not(unix), not(windows))']])
})

test('scanRustItems blanks the attributes of a dead item and a cfg_attr whose predicate never holds', (t) => {
  const src = `
    #[cfg(feature = "serde")]
    #[derive(serde::Serialize, serde::Deserialize)]
    pub struct Gated;
    #[cfg_attr(feature = "serde", derive(serde::Serialize))]
    #[derive(Clone)]
    pub struct Live;
    #[cfg_attr(feature = "arbitrary", derive(arbitrary::Arbitrary))]
    pub struct Fuzzed;`
  t.assert.deepStrictEqual(specs(scanRustItems(src, { features: new Set(['arbitrary']) }).refs), ['arbitrary::Arbitrary'])
  // Undecided features keep the attribute's paths (the crate may well be compiled with them).
  t.assert.deepStrictEqual(specs(scanRustItems(src).refs).toSorted(), ['arbitrary::Arbitrary', 'serde::Deserialize', 'serde::Serialize'])
})

test('scanRustItems marks an invoked path as a macro call', (t) => {
  const { refs } = scanRustItems('fn f() { $crate::span!(1); crate::span::Span::new(); if crate::flag::x != 1 { crate::m! { } } }\n')
  t.assert.deepStrictEqual(rows(refs, 'spec', 'macroCall'), [['crate::span', true], ['crate::span::Span::new', false], ['crate::flag::x', false], ['crate::m', true]])
})

test('scanRustItems declares nothing a macro_rules! with no name holds, whatever macro came before it', (t) => {
  for (const src of ['macro_rules! { mod x; use a::b; }', 'macro_rules! (mod x;);', 'macro_rules! named { () => {}; }\nmacro_rules! { mod x; include!("x.rs"); }']) {
    const { mods, imports, includes } = scanRustItems(`${src}\nmod real;\n`)
    t.assert.deepStrictEqual([names(mods), imports, includes], [['real'], [], []], src)
  }
})

test('scanRustItems skips a quote!-family body wherever it comes from, unless the file defines that macro itself', (t) => {
  const own = scanRustItems('macro_rules! quote { ($($t:tt)*) => {} }\nfn f() { quote! { crate::a::b() } }\n')
  t.assert.deepStrictEqual(specs(own.refs), ['crate::a::b'])
  const ext = scanRustItems('fn f() { quote::quote! { crate::a::b() } ::quote::quote_spanned! { crate::c::d() } }\n')
  t.assert.deepStrictEqual(ext.refs, [])
})

test('scanRustItems reads every include argument form, and counts the ones it cannot follow', (t) => {
  const { includes, unfollowed, macros } = scanRustItems([
    'const A: &str = include_str!("with \\"quote\\" and \\\\ back.txt");',
    'const B: &str = include_str!(r#"raw "quoted".txt"#);',
    'const C: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/data/blob.bin"));',
    'const D: &str = include_str!(concat!("../", "x.txt"));',
    'const E: &str = include_str!(concat!(env!("OUT_DIR"), "/gen.rs"));',
    'macro_rules! doc { () => { include_str!("../README.md") } }',
  ].join('\n'))
  t.assert.deepStrictEqual(includes, [
    { kind: 'include_str', path: 'with "quote" and \\ back.txt', base: 'file', conditional: false },
    { kind: 'include_str', path: 'raw "quoted".txt', base: 'file', conditional: false },
    { kind: 'include_bytes', path: 'data/blob.bin', base: 'manifest', conditional: false },
  ])
  t.assert.equal(unfollowed, 1) // `concat!("../", "x.txt")`; the OUT_DIR one is build output
  // The include in a macro body is the macro's: resolved relative to whichever file invokes it.
  t.assert.deepStrictEqual(rows(macros, 'name', 'exported', 'includes'), [['doc', false, [{ kind: 'include_str', path: '../README.md', base: 'file' }]]])
})

test('scanRustItems reads a manifest-relative include inside a doc attribute', (t) => {
  const { includes } = scanRustItems('#![doc = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/README.md"))]\n#[doc = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/docs/a.md"))]\npub struct S;\n')
  t.assert.deepStrictEqual(includes, [
    { kind: 'include_str', path: 'README.md', base: 'manifest', conditional: false },
    { kind: 'include_str', path: 'docs/a.md', base: 'manifest', conditional: false },
  ])
})

test('scanRustItems records include macros with a literal path and bare macro invocations, and honours an inner #![cfg]', (t) => {
  const items = scanRustItems([
    'include!("generated/consts.rs");',
    'const T: &str = include_str!("../data/table.txt");',
    'const B: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/blob.bin"));',
    'fn f() { ready!(x); println!("{}", a != b); }',
    'mod dead { #![cfg(feature = "never")] mod ghost; use phantom::X; }',
    'mod live;',
  ].join('\n'), { features: new Set() })
  t.assert.deepStrictEqual(items.includes, [
    { kind: 'include', path: 'generated/consts.rs', base: 'file', conditional: false },
    { kind: 'include_str', path: '../data/table.txt', base: 'file', conditional: false },
  ])
  t.assert.equal(items.unfollowed, 0) // `OUT_DIR` is build output: nothing to warn about
  t.assert.deepStrictEqual([...items.calls.keys()].toSorted(), ['concat', 'env', 'include', 'include_bytes', 'include_str', 'println', 'ready']) // `a != b` is no invocation
  t.assert.deepStrictEqual(names(items.mods), ['live']) // the inline module's inner cfg can't hold: emptied
  t.assert.deepStrictEqual(items.refs, [])
  // Inside attributes: the module's own `#![doc = …]`, a live item's `#[doc = …]`, not a dead item's.
  const attrs = scanRustItems(`
    #![doc = include_str!("../README.md")]
    #[doc = include_str!("docs/live.md")]
    pub fn live() {}
    #[cfg(feature = "never")]
    #[doc = include_str!("docs/dead.md")]
    pub fn dead() {}`, { features: new Set() })
  t.assert.deepStrictEqual(attrs.includes.map((inc) => inc.path), ['../README.md', 'docs/live.md'])
  // At the top of a file an inner cfg that can't hold empties the whole file; an undecided one keeps it.
  const gated = scanRustItems('#![cfg(feature = "never")]\nmod ghost;\nuse phantom::X;\n', { features: new Set() })
  t.assert.deepStrictEqual([gated.mods, gated.refs], [[], []])
  t.assert.deepStrictEqual(names(scanRustItems('#![cfg(feature = "never")]\nmod ghost;\n').mods), ['ghost'])
})

test('scanRustItems leaves an include rustc would refuse unfollowed, and reads a long concat! tail in linear time', (t) => {
  const bad = scanRustItems('const A: &str = include_str!("a\\u{110000}b");\nconst B: &str = include_str!("a\\u{d800}b");\n')
  t.assert.deepStrictEqual(bad.includes, [])
  t.assert.equal(bad.unfollowed, 2)
  const spaced = scanRustItems(`const C: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/x.txt" ,${' '.repeat(5)}));`)
  t.assert.deepStrictEqual(spaced.includes, [{ kind: 'include_str', path: 'x.txt', base: 'manifest', conditional: false }])
  const started = performance.now()
  scanRustItems(`const D: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "a"${' '.repeat(200_000)}b));`)
  t.assert.ok(performance.now() - started < 2000, 'a whitespace run in a concat! tail must not be re-scanned from each space')
})

// --- module files ---

// The sources a crate has, empty.
const holding = (...files) => new Map(files.map((file) => [file, '']))

test('getModuleDir places submodules of crate roots / mod.rs as siblings', (t) => {
  t.assert.equal(getModuleDir('src/main.rs'), 'src')
  t.assert.equal(getModuleDir('src/lib.rs'), 'src')
  t.assert.equal(getModuleDir('src/foo/mod.rs'), 'src/foo')
  t.assert.equal(getModuleDir('main.rs'), '')
})

test('getModuleDir places submodules of other files under a stem subdir, unless the file is a root by role', (t) => {
  t.assert.equal(getModuleDir('src/foo.rs'), 'src/foo')
  t.assert.equal(getModuleDir('src/a/b.rs'), 'src/a/b')
  t.assert.equal(getModuleDir('src/bin/tool.rs', { root: true }), 'src/bin')
  t.assert.equal(getModuleDir('tests/it.rs', { root: true }), 'tests')
})

test('resolveModPath resolves to <dir>/<name>.rs then <dir>/<name>/mod.rs (knownSources)', (t) => {
  const knownSources = holding('src/foo.rs', 'src/bar/mod.rs')
  t.assert.equal(resolveModPath('foo', 'src/main.rs', { knownSources }), 'src/foo.rs')
  t.assert.equal(resolveModPath('bar', 'src/main.rs', { knownSources }), 'src/bar/mod.rs')
  t.assert.equal(resolveModPath('absent', 'src/main.rs', { knownSources }), null)
})

test('resolveModPath resolves against the filesystem in walk mode', (t) => {
  const baseDir = fixturePath('rust-bundle/mod-rs')
  t.assert.equal(resolveModPath('foo', 'src/main.rs', { baseDir }), 'src/foo/mod.rs')
  t.assert.equal(resolveModPath('nope', 'src/main.rs', { baseDir }), null)
})

test('resolveModPath treats a root-by-role entry as a crate root (siblings), with the stem rule as fallback', (t) => {
  const knownSources = holding('src/bin/helper.rs', 'src/other/util.rs')
  const roots = new Set(['src/bin/tool.rs', 'src/other.rs'])
  t.assert.equal(resolveModPath('helper', 'src/bin/tool.rs', { knownSources, roots }), 'src/bin/helper.rs')
  t.assert.equal(resolveModPath('helper', 'src/bin/tool.rs', { knownSources }), null) // not a root: src/bin/tool/helper.rs
  t.assert.equal(resolveModPath('util', 'src/other.rs', { knownSources, roots }), 'src/other/util.rs')
})

test('resolveModPath places a mod declared inside inline modules under their directories', (t) => {
  const knownSources = holding('src/outer/inner.rs', 'src/a/outer/deep/leaf.rs')
  t.assert.equal(resolveModPath('inner', 'src/main.rs', { knownSources, inlinePath: ['outer'] }), 'src/outer/inner.rs')
  t.assert.equal(resolveModPath('leaf', 'src/a.rs', { knownSources, inlinePath: ['outer', 'deep'] }), 'src/a/outer/deep/leaf.rs')
})

test('resolveModPath treats a #[path]-loaded file like mod.rs: its submodules sit beside it', (t) => {
  const knownSources = holding('src/de/extra.rs', 'src/de/seed/extra.rs')
  t.assert.equal(resolveModPath('extra', 'src/de/seed.rs', { knownSources, pathLoaded: new Set(['src/de/seed.rs']) }), 'src/de/extra.rs')
  t.assert.equal(resolveModPath('extra', 'src/de/seed.rs', { knownSources }), 'src/de/seed/extra.rs') // a plain module file
})

test('resolveExplicitModPath follows rustc: relative to the file dir, or to the module dir + inline path', (t) => {
  const knownSources = holding('src/discouraged.rs', 'src/de/seed.rs', 'src/raw/mod.rs', 'src/a/b/x/other.rs')
  // syn: `#[path = "discouraged.rs"]` in src/parse.rs names the sibling, not src/parse/discouraged.rs
  t.assert.equal(resolveExplicitModPath('discouraged.rs', 'src/parse.rs', { knownSources }), 'src/discouraged.rs')
  t.assert.equal(resolveExplicitModPath('de/seed.rs', 'src/lib.rs', { knownSources }), 'src/de/seed.rs')
  // hashbrown: `pub mod raw { #[path = "mod.rs"] mod inner; }` in src/lib.rs
  t.assert.equal(resolveExplicitModPath('mod.rs', 'src/lib.rs', { knownSources, inlinePath: ['raw'] }), 'src/raw/mod.rs')
  // Of a file that is no mod.rs, the stem's directory comes first.
  t.assert.equal(resolveExplicitModPath('other.rs', 'src/a/b.rs', { knownSources, inlinePath: ['x'] }), 'src/a/b/x/other.rs')
})

test('resolveExplicitModPath refuses absolute and root-escaping paths', (t) => {
  const knownSources = holding('outside.rs', 'src/x.rs')
  t.assert.equal(resolveExplicitModPath('/etc/passwd', 'src/main.rs', { knownSources }), null)
  t.assert.equal(resolveExplicitModPath('../../outside.rs', 'src/main.rs', { knownSources }), null)
  t.assert.equal(resolveExplicitModPath('../outside.rs', 'src/main.rs', { knownSources }), 'outside.rs') // stays inside the root
  t.assert.equal(resolveExplicitModPath('./x.rs', 'src/main.rs', { knownSources }), 'src/x.rs')
})

test('resolveModDecl lists cfg_attr variants under their predicate plus the default file as fallback', (t) => {
  const knownSources = holding('src/sys/unix.rs', 'src/sys/windows.rs', 'src/sys/mock.rs', 'src/sys.rs')
  const decl = { name: 'sys', inlinePath: [], conditional: false, paths: [{ path: 'sys/unix.rs', cfg: 'unix' }, { path: 'sys/windows.rs', cfg: 'windows' }, { path: 'sys/nope.rs', cfg: 'wasi' }] }
  t.assert.deepStrictEqual(resolveModDecl(decl, 'src/lib.rs', { knownSources }), [
    { cfg: 'unix', file: 'src/sys/unix.rs', explicit: true },
    { cfg: 'windows', file: 'src/sys/windows.rs', explicit: true },
    { cfg: null, file: 'src/sys.rs', explicit: false },
  ])
  // A variant whose predicate can't hold is the scanner's to drop, for the build it scans under.
  const src = '#[cfg_attr(unix, path = "sys/unix.rs")]\n#[cfg_attr(test, path = "sys/mock.rs")]\nmod sys;\n'
  const pathsOf = (source, options) => rows(scanRustItems(source, options).mods, 'paths', 'noDefault')
  t.assert.deepStrictEqual(pathsOf(src), [[[{ path: 'sys/unix.rs', cfg: 'unix' }], false]])
  // rustc applies the first variant whose predicate holds. One that holds in the scanned build ends
  // the list and rules out the default lookup; it is the `#[path]` outright only when nothing
  // undecided precedes it.
  t.assert.deepStrictEqual(pathsOf(src, { test: true }), [[[{ path: 'sys/unix.rs', cfg: 'unix' }, { path: 'sys/mock.rs', cfg: 'test' }], true]])
  t.assert.deepStrictEqual(resolveModDecl(scanRustItems(src, { test: true }).mods[0], 'src/lib.rs', { knownSources }).map((x) => x.file), ['src/sys/unix.rs', 'src/sys/mock.rs'])
  t.assert.deepStrictEqual(pathsOf('#[cfg_attr(test, path = "sys/mock.rs")]\n#[cfg_attr(unix, path = "sys/unix.rs")]\nmod sys;\n', { test: true }), [[[{ path: 'sys/mock.rs', cfg: null }], true]])
  // An unconditional #[path] is authoritative: no default lookup.
  const explicit = { name: 'seed', inlinePath: [], conditional: false, paths: [{ path: 'sys/unix.rs', cfg: null }] }
  t.assert.deepStrictEqual(resolveModDecl(explicit, 'src/lib.rs', { knownSources }), [{ cfg: null, file: 'src/sys/unix.rs', explicit: true }])
})

// --- Cargo manifests ---

test('parseCargoManifest reads package, lib, dependencies in every shape, and workspace tables', (t) => {
  const m = parseCargoManifest([
    '[package]', 'name = "my-app" # the crate', 'version.workspace = true', 'edition = "2021"',
    '[lib]', 'name = "myapp_lib"', 'path = "src/the_lib.rs"',
    '[dependencies]', 'serde = "1"', 'util = { path = "../util", features = ["x"] }', 'tools = { package = "dev-tools", path = "../tools" }', 'shared = { workspace = true }',
    '[dependencies.inline-sub]', 'path = "../sub"',
    "[target.'cfg(unix)'.dependencies]", 'nix = { path = "../nix" }',
    '[dev-dependencies]', 'tempfile = "3"',
    '[workspace]', 'members = ["crates/*"]',
    '[workspace.package]', 'version = "0.9.0"',
    '[workspace.dependencies]', 'shared = { path = "crates/shared" }',
  ].join('\n'))
  t.assert.deepStrictEqual(m.package, { name: 'my-app', version: '0.9.0', edition: '2021', build: null }) // the version its own [workspace] gives
  t.assert.deepStrictEqual(m.lib, { name: 'myapp_lib', path: 'src/the_lib.rs', procMacro: false })
  // Each of these stands in one table, which says what it is.
  const deps = [...m.deps].map(([name, { kinds }]) => {
    const [{ path, package: of, renamed, inherited }] = kinds.values()
    return { name, path, package: of, renamed, inherited, kinds: [...kinds.keys()] }
  })
  t.assert.deepStrictEqual(deps.toSorted((a, b) => (a.name < b.name ? -1 : 1)), [
    { name: 'inline_sub', path: '../sub', package: 'inline-sub', renamed: false, inherited: false, kinds: ['normal'] },
    { name: 'nix', path: '../nix', package: 'nix', renamed: false, inherited: false, kinds: ['normal@cfg(unix)'] }, // a target table: its own request
    { name: 'serde', path: null, package: 'serde', renamed: false, inherited: false, kinds: ['normal'] },
    { name: 'shared', path: 'crates/shared', package: 'shared', renamed: false, inherited: true, kinds: ['normal'] }, // relative to the workspace root
    { name: 'tempfile', path: null, package: 'tempfile', renamed: false, inherited: false, kinds: ['dev'] },
    { name: 'tools', path: '../tools', package: 'dev-tools', renamed: true, inherited: false, kinds: ['normal'] },
    { name: 'util', path: '../util', package: 'util', renamed: false, inherited: false, kinds: ['normal'] },
  ])
  t.assert.equal(m.isWorkspace, true)
  t.assert.deepStrictEqual(m.cargo.workspace.members, ['crates/*'])
})

test('parseCargoManifest returns no package for a virtual manifest, and refuses a package without a name', (t) => {
  t.assert.equal(parseCargoManifest('[workspace]\nmembers = ["a"]\n').package, null)
  t.assert.throws(() => parseCargoManifest('[package]\nversion = "1.0.0"\n', 'Cargo.toml'), { name: 'LockfileError', message: 'Cargo.toml: package.name: expected a string, found nothing' })
})

test('createCargoContext identifies the owning package, resolving version.workspace through the root', (t) => {
  const cargo = createCargoContext(fixturePath('rust-bundle/workspace'))
  t.assert.deepStrictEqual(cargo.packageInfo('crates/app/src/main.rs'), { dir: 'crates/app', name: 'app', version: '0.3.0' })
  t.assert.deepStrictEqual(cargo.packageInfo('crates/util/src/detail.rs'), { dir: 'crates/util', name: 'util', version: '0.2.0' })
  t.assert.equal(cargo.packageInfo('Cargo.toml'), null) // the workspace root has no [package]
  t.assert.equal(createCargoContext(fixturePath('rust-bundle/basic')).packageInfo('src/main.rs'), null)
})

test('createCargoContext resolves path deps (workspace-inherited, renamed, [lib] path) to their lib root', (t) => {
  const cargo = createCargoContext(fixturePath('rust-bundle/workspace'))
  t.assert.equal(cargo.resolveCrate('util', 'crates/app/src/main.rs'), 'crates/util/src/util_lib.rs')
  t.assert.equal(cargo.resolveCrate('tools', 'crates/app/src/main.rs'), 'crates/tools/src/lib.rs')
  t.assert.equal(cargo.resolveCrate('serde', 'crates/app/src/main.rs'), null) // registry dep, not in-tree
  t.assert.equal(cargo.resolveCrate('util', 'crates/tools/src/lib.rs'), null) // not a dep of that package
})

test('createCargoContext resolves the package\'s own crate name to its lib, and vendored crates', (t) => {
  const own = createCargoContext(fixturePath('rust-bundle/lib-bin'))
  t.assert.equal(own.resolveCrate('my_app', 'src/main.rs'), 'src/lib.rs')
  t.assert.equal(own.resolveCrate('my_app', 'tests/smoke.rs'), 'src/lib.rs')
  t.assert.equal(own.resolveCrate('my_app', 'src/lib.rs'), null) // never itself
  const vendored = createCargoContext(fixturePath('rust-bundle/vendored-transitive'))
  t.assert.equal(vendored.resolveCrate('alpha', 'src/main.rs'), 'vendor/alpha/src/lib.rs')
  t.assert.equal(vendored.resolveCrate('beta_lib', 'vendor/alpha/src/lib.rs'), 'vendor/beta-lib/src/lib.rs') // hyphenated dir
  t.assert.equal(vendored.resolveCrate('missing_crate', 'src/main.rs'), null)
})

test('resolveVendoredCrate finds a vendored root among known sources, either spelling', (t) => {
  const knownSources = holding('vendor/beta-lib/src/lib.rs', 'vendor/gamma/src/lib.rs')
  t.assert.equal(resolveVendoredCrate('beta_lib', { knownSources }), 'vendor/beta-lib/src/lib.rs')
  t.assert.equal(resolveVendoredCrate('gamma', { knownSources }), 'vendor/gamma/src/lib.rs')
  t.assert.equal(resolveVendoredCrate('delta', { knownSources }), null)
})

// --- walk ---

const walk = (project, entry) => collectRustFilesFromDisk(fixturePath('rust-bundle', project), [entry])
const collected = async (project, entry) => [...(await walk(project, entry)).keys()].toSorted()

for (const [behaviour, project, files] of [
  ['walks mod declarations from the entry', 'basic', ['src/foo.rs', 'src/main.rs']],
  ['follows nested mods into stem subdirectories', 'nested', ['src/foo.rs', 'src/foo/bar.rs', 'src/main.rs']],
  ['follows mod.rs-style submodules', 'mod-rs', ['src/foo/bar.rs', 'src/foo/mod.rs', 'src/main.rs']],
  ['does not follow inline mods or absent mods', 'inline-mod', ['src/main.rs', 'src/real.rs']],
  ['does not pull in external crates that are not in-tree', 'external-crate', ['src/local.rs', 'src/main.rs']],
]) {
  test(`collectRustFilesFromDisk ${behaviour}`, async (t) => {
    t.assert.deepStrictEqual(await collected(project, 'src/main.rs'), files)
  })
}

test('collectRustFilesFromDisk treats every entry as a crate root (src/bin, tests) and pulls the own lib in', async (t) => {
  t.assert.deepStrictEqual(await collected('lib-bin', 'src/bin/tool.rs'), ['src/bin/helper.rs', 'src/bin/tool.rs', 'src/cli.rs', 'src/config.rs', 'src/lib.rs'])
  // A test target: its `#[cfg(test)] mod helpers;` is live.
  t.assert.deepStrictEqual(await collected('lib-bin', 'tests/smoke.rs'), ['src/cli.rs', 'src/config.rs', 'src/lib.rs', 'tests/common/mod.rs', 'tests/helpers.rs', 'tests/smoke.rs'])
})

test('collectRustFilesFromDisk honours #[path] in every position and inline-nested mods', async (t) => {
  // src/de/seed.rs is loaded via #[path]: its own `mod extra;` is src/de/extra.rs, beside it, like a mod.rs
  t.assert.deepStrictEqual(await collected('path-attr', 'src/lib.rs'), [
    'src/de.rs', 'src/de/extra.rs', 'src/de/seed.rs', 'src/discouraged.rs', 'src/documented.rs', 'src/lib.rs', 'src/parse.rs', 'src/private/mod.rs',
    'src/raw/mod.rs', 'src/sys.rs', 'src/sys/unix.rs', 'src/sys/windows.rs',
  ])
  t.assert.deepStrictEqual(await collected('inline-nested', 'src/main.rs'), ['src/main.rs', 'src/outer/deep/leaf.rs', 'src/outer/inner.rs'])
})

test('collectRustFilesFromDisk follows path deps and vendored crates transitively (`extern crate … as` too)', async (t) => {
  // util's `std` is a default feature; app's `default-features = false` on the inherited entry is ignored
  // (the workspace entry keeps defaults), so std_impl.rs is in.
  t.assert.deepStrictEqual(await collected('workspace', 'crates/app/src/main.rs'), [
    'crates/app/src/local.rs', 'crates/app/src/main.rs', 'crates/tools/src/lib.rs', 'crates/util/src/detail.rs', 'crates/util/src/std_impl.rs', 'crates/util/src/util_lib.rs',
  ])
  // `use gamma;` and `use delta::{self, D};` name the crates themselves: followed like any other import
  t.assert.deepStrictEqual(await collected('vendored-transitive', 'src/main.rs'), [
    'src/main.rs', 'vendor/alpha/src/inner.rs', 'vendor/alpha/src/lib.rs', 'vendor/beta-lib/src/lib.rs', 'vendor/delta/src/lib.rs', 'vendor/gamma/src/lib.rs',
  ])
})

// --- tree ---

// A file's edges as an object: each spec -> its file, or its files by cfg.
const plain = (edges) => (edges instanceof Map ? Object.fromEntries([...edges].map(([spec, target]) => [spec, plain(target)])) : edges)

// What buildRustTree() makes of `sources`: the tree, the parts of it most tests check, the warnings, and `edges(file)`.
const buildTree = (sources, options) => {
  const { result: tree, warnings } = captureWarnings(() => buildRustTree(sources, options))
  return { sources, tree, missing: tree.missing, unresolvedCrates: [...tree.unresolvedCrates].toSorted(), warnings, edges: (file) => plain(tree.resolutions.get(file)) }
}
// The same for a crate given as `{ path: text }`, rooted at src/lib.rs by default …
const treeOf = (files, options) => buildTree(new Map(Object.entries(files)), { roots: ['src/lib.rs'], ...options })
// … and for a fixture project, as collected from `entry`.
const treeOfProject = async (project, entry, options) => buildTree(await walk(project, entry), options)

// The files an edge may lead to, whatever their cfgs.
const candidates = (target) => (typeof target === 'object' ? Object.values(target).toSorted() : [target])

test('crateRoots is every main.rs/lib.rs first, then the loaded entries', (t) => {
  const sources = holding('src/bin/tool.rs', 'src/lib.rs', 'src/util.rs', 'vendor/x/src/lib.rs', 'vendor/x/src/main.rs')
  t.assert.deepStrictEqual([...crateRoots(sources, ['src/bin/tool.rs', 'gone.rs'])], ['src/lib.rs', 'vendor/x/src/lib.rs', 'vendor/x/src/main.rs', 'src/bin/tool.rs'])
})

test('buildModuleTrees maps module paths to files per crate root, and files back to their module', async (t) => {
  const { sources, tree } = await treeOfProject('nested', 'src/main.rs')
  const { trees, files } = buildModuleTrees(sources, tree.resolutions, crateRoots(sources))
  t.assert.deepStrictEqual(trees.get('src/main.rs'), new Map([['crate', 'src/main.rs'], ['crate::foo', 'src/foo.rs'], ['crate::foo::bar', 'src/foo/bar.rs']]))
  t.assert.deepStrictEqual(files.get('src/foo/bar.rs'), { root: 'src/main.rs', modulePath: 'crate::foo::bar', leaves: [], parent: 'src/foo.rs', roots: new Set(['src/main.rs']) })
})

test('buildModuleTrees lets a named root claim a glob-listed module file before that file claims itself', (t) => {
  // `stasis bundle src/*.rs` lists src/util.rs as an entry although lib.rs declares it: its
  // `crate::` paths must still resolve in lib's tree, not against a one-file tree of its own.
  const { edges } = treeOf({
    'src/lib.rs': 'pub mod util;\npub const VERSION: u8 = 1;\n',
    'src/util.rs': 'use crate::VERSION;\n',
  }, { roots: ['src/util.rs', 'src/lib.rs'] })
  t.assert.deepStrictEqual(edges('src/util.rs'), { 'crate::VERSION': 'src/lib.rs' })
})

test('buildModuleTrees keeps a lib and a bin apart (no shared `crate` key) whatever the entry order', (t) => {
  const files = {
    'src/lib.rs': 'pub mod abc;\npub const VERSION: u8 = 1;\n',
    'src/abc.rs': 'use crate::VERSION;\n',
    'src/main.rs': 'mod cli;\nuse crate::cli::run;\n',
    'src/cli.rs': 'pub fn run() {}\n',
  }
  for (const roots of [['src/lib.rs', 'src/main.rs'], ['src/main.rs', 'src/lib.rs']]) {
    const { edges } = treeOf(files, { roots })
    t.assert.equal(edges('src/abc.rs')['crate::VERSION'], 'src/lib.rs', `roots ${roots}`)
    t.assert.equal(edges('src/main.rs')['crate::cli::run'], 'src/cli.rs', `roots ${roots}`)
  }
})

test('buildModuleTrees handles a pathologically deep mod chain without overflowing the stack', (t) => {
  // Recursive descent would overflow at ~10k frames: the walk is iterative, and depth-bounded.
  const N = 20_000
  const sources = new Map([['main.rs', '']])
  const resolutions = new Map([['main.rs', new Map([['mod m0', 'm0.rs']])]])
  for (let i = 0; i < N; i++) {
    sources.set(`m${i}.rs`, '')
    resolutions.set(`m${i}.rs`, i + 1 < N ? new Map([[`mod m${i + 1}`, `m${i + 1}.rs`]]) : new Map())
  }
  const tree = buildModuleTrees(sources, resolutions, new Set(['main.rs'])).trees.get('main.rs')
  t.assert.equal(tree.get('crate'), 'main.rs')
  t.assert.ok(tree.size <= 1002, `module-tree depth should be capped, got ${tree.size}`)
})

test('buildRustTree records mod edges and crate:: use edges', async (t) => {
  const { tree, missing, unresolvedCrates, edges } = await treeOfProject('use-crate', 'src/main.rs')
  t.assert.deepStrictEqual(Object.keys(tree).toSorted(), ['missing', 'resolutions', 'sources', 'unresolvedCrates', 'wantedRoots', 'wantedUnits'])
  t.assert.deepStrictEqual([tree.wantedRoots, missing, unresolvedCrates], [[], [], []])
  t.assert.deepStrictEqual(edges('src/main.rs'), {
    'mod foo': 'src/foo.rs',
    'mod bar': 'src/bar.rs',
    'crate::foo::Greeter': 'src/foo.rs',
    'bar::run': 'src/bar.rs', // a relative path to a child module, in expression position
  })
  t.assert.deepStrictEqual(edges('src/bar.rs'), { 'crate::foo::Greeter': 'src/foo.rs' })
  t.assert.deepStrictEqual(edges('src/foo.rs'), {})
})

test('buildRustTree records an edge per path of a brace-grouped / multi-line use', async (t) => {
  const { missing, edges } = await treeOfProject('use-groups', 'src/main.rs')
  t.assert.deepStrictEqual(missing, []) // `mod ghost;` stands in a comment
  t.assert.deepStrictEqual(edges('src/main.rs'), {
    ...Object.fromEntries(['config', 'errors', 'util', 'macros', 'a', 'b'].map((name) => [`mod ${name}`, `src/${name}.rs`])),
    'mod net': 'src/net/mod.rs',
    'mod after_string': 'src/after_string.rs', // after a `//` in a string, on its line
    'crate::config::Config': 'src/config.rs',
    'crate::errors::AppError': 'src/errors.rs',
    'crate::net::client::Client': 'src/net/client.rs',
    'crate::util::helper': 'src/util.rs',
    'crate::net::server::Server': 'src/net/server.rs',
    'crate::a': 'src/a.rs', // `pub use crate::a::*`
    'b::go': 'src/b.rs',
    'after_string::go': 'src/after_string.rs',
    'm!': 'src/macros.rs',
  })
})

test('buildRustTree resolves super:: and self:: paths against the module tree', async (t) => {
  const { edges } = await treeOfProject('use-groups', 'src/main.rs')
  // `use super::*` inside `mod tests { }` names the enclosing file itself: no self edge.
  t.assert.deepStrictEqual(edges('src/util.rs'), { 'super::config::Config': 'src/config.rs', super: 'src/main.rs' })
  t.assert.equal(edges('src/net/mod.rs')['self::client::Client'], 'src/net/client.rs')
  t.assert.deepStrictEqual(edges('src/net/client.rs'), { 'super::server::Server': 'src/net/server.rs' })
})

test('buildRustTree rescans a file whose content changed in a reused sources map', (t) => {
  const sources = new Map([['src/lib.rs', 'mod a;\n'], ['src/a.rs', ''], ['src/b.rs', '']])
  t.assert.deepStrictEqual(buildTree(sources, { roots: ['src/lib.rs'] }).edges('src/lib.rs'), { 'mod a': 'src/a.rs' })
  sources.set('src/lib.rs', 'mod a;\nmod b;\n')
  t.assert.deepStrictEqual(buildTree(sources, { roots: ['src/lib.rs'] }).edges('src/lib.rs'), { 'mod a': 'src/a.rs', 'mod b': 'src/b.rs' })
})

test('buildRustTree gives the same answers whatever order the sources come in', (t) => {
  const files = Object.entries({
    'src/lib.rs': 'mod sys;\nmod user;\n',
    'src/sys.rs': '#[cfg(unix)] #[path = "sys/u.rs"] mod imp;\n#[cfg(windows)] #[path = "sys/w.rs"] mod imp;\npub use self::imp::*;\n',
    'src/sys/u.rs': 'pub struct Thing;\n',
    'src/sys/w.rs': 'pub struct Thing;\n',
    'src/user.rs': 'use crate::sys::Thing;\n',
  })
  const answers = new Set(files.map((_, i) => {
    const { edges } = treeOf(Object.fromEntries([...files.slice(i), ...files.slice(0, i)]))
    return JSON.stringify(files.map(([file]) => edges(file)))
  }))
  t.assert.equal(answers.size, 1)
  const [answer] = answers
  t.assert.deepStrictEqual(JSON.parse(answer).at(-1)['crate::sys::Thing'], { unix: 'src/sys/u.rs', windows: 'src/sys/w.rs' }) // each variant, under its cfg
})

// --- tree: modules and their files ---

test('buildRustTree keys a mod inside inline modules by its inline path, and resolves paths into it', async (t) => {
  const { missing, edges } = await treeOfProject('inline-nested', 'src/main.rs', { roots: ['src/main.rs'] })
  t.assert.deepStrictEqual(missing, []) // `mod fixtures;` under #[cfg(test)], with no file, is tolerated
  t.assert.deepStrictEqual(edges('src/main.rs'), {
    'mod outer::inner': 'src/outer/inner.rs',
    'mod outer::deep::leaf': 'src/outer/deep/leaf.rs',
    'outer::inner::go': 'src/outer/inner.rs',
    'outer::deep::leaf::x': 'src/outer/deep/leaf.rs',
    'super::inner::go': 'src/outer/inner.rs', // inside `outer::tests`
  })
})

test('buildRustTree records #[cfg_attr(…, path)] variants as a cfg-keyed map with the default under "*"', async (t) => {
  const { missing, edges } = await treeOfProject('path-attr', 'src/lib.rs', { roots: ['src/lib.rs'] })
  t.assert.deepStrictEqual(missing, [])
  // `mod exotic`, platform-gated with nothing on disk, is omitted, and not missing.
  t.assert.deepStrictEqual(edges('src/lib.rs'), {
    'mod de': 'src/de.rs',
    'mod parse': 'src/parse.rs',
    'mod __private': 'src/private/mod.rs',
    'mod seed': 'src/de/seed.rs',
    'mod raw::inner': 'src/raw/mod.rs',
    inner: 'src/raw/mod.rs', // `pub use inner::*` inside `raw`
    'mod sys': { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs', '*': 'src/sys.rs' },
    'mod documented': 'src/documented.rs',
  })
  t.assert.deepStrictEqual(edges('src/parse.rs'), { 'mod discouraged': 'src/discouraged.rs' })
  t.assert.deepStrictEqual(edges('src/de.rs'), { 'crate::__private::helper': 'src/private/mod.rs', 'super::seed::Seed': 'src/de/seed.rs' })
  t.assert.deepStrictEqual(edges('src/de/seed.rs'), { 'mod extra': 'src/de/extra.rs' }) // the #[path]-loaded file owns its dir
})

test('buildRustTree follows a #[path] after an undecided cfg_attr, one on an inline module, a raw string, and past a \\x char', (t) => {
  const { edges, missing } = treeOf({
    'src/main.rs': [
      '#[cfg_attr(windows, path = "win.rs")]', '#[path = "other.rs"]', 'mod imp;',
      '#[cfg_attr(not(test), path = "dir")]', 'mod m { pub mod a; }',
      '#[path = r"raw.rs"]', 'mod raw;',
      'const A: [char; 2] = [\'\\x41\',\'"\'];', 'mod real;', // misread, `'\x41'` lets the `'"'` hide the mod
      '',
    ].join('\n'),
    'src/win.rs': '',
    'src/other.rs': '',
    'src/dir/a.rs': '',
    'src/raw.rs': '',
    'src/real.rs': '',
  }, { roots: ['src/main.rs'] })
  t.assert.deepStrictEqual(missing, [])
  t.assert.deepStrictEqual(edges('src/main.rs'), {
    'mod imp': { windows: 'src/win.rs', '*': 'src/other.rs' },
    'mod m::a': 'src/dir/a.rs',
    'mod raw': 'src/raw.rs',
    'mod real': 'src/real.rs',
  })
})

test('buildRustTree finds the modules of an inline module with its own #[path]', (t) => {
  const { edges, missing } = treeOf({
    'src/lib.rs': 'pub mod message;\n',
    'src/message/mod.rs': '#[cfg(not(target_os = "solana"))]\n#[path = ""]\nmod non_bpf_modules {\n    mod account_keys;\n    mod versions;\n    pub use {account_keys::*, versions::*};\n}\n#[cfg(not(target_os = "solana"))]\npub use non_bpf_modules::*;\n',
    'src/message/account_keys.rs': 'pub struct AccountKeys;\n',
    'src/message/versions/mod.rs': 'pub enum VersionedMessage {}\n',
  })
  t.assert.deepStrictEqual(missing, [])
  t.assert.deepStrictEqual(edges('src/message/mod.rs'), {
    'mod non_bpf_modules::account_keys': 'src/message/account_keys.rs',
    'mod non_bpf_modules::versions': 'src/message/versions/mod.rs',
    account_keys: 'src/message/account_keys.rs', // `pub use {account_keys::*, …}` inside the inline module
    versions: 'src/message/versions/mod.rs',
    // `pub use non_bpf_modules::*` names the inline module, of this very file: no edge.
  })
})

test('buildRustTree resolves the submodules of a file mounted both through #[path] and a plain mod', (t) => {
  // rustc mounts src/b.rs twice: as `crate::b`, whose `mod c;` is src/b/c.rs, and as `crate::alias`, whose would be
  // src/c.rs. The loader keeps the one that exists.
  const { edges, missing } = treeOf({
    'src/lib.rs': 'mod b;\n#[path = "b.rs"]\nmod alias;\n',
    'src/b.rs': 'mod c;\n',
    'src/b/c.rs': '',
  })
  t.assert.deepStrictEqual(missing, [])
  t.assert.deepStrictEqual(edges('src/b.rs'), { 'mod c': 'src/b/c.rs' })
})

test('buildRustTree flattens a mod whose every cfg names the same file', (t) => {
  // libc declares its `mod primitives` so, under a dozen cfgs.
  const { edges } = treeOf({
    'src/lib.rs': '#[cfg(unix)] mod primitives;\n#[cfg(windows)] mod primitives;\n#[cfg(target_os = "fuchsia")] mod primitives;\n',
    'src/primitives.rs': '',
  })
  t.assert.deepStrictEqual(edges('src/lib.rs'), { 'mod primitives': 'src/primitives.rs' })
})

test('buildRustTree keeps every file of same-name mods a cfg_if! or cfg macros declare, keyed by branch cfg or macro', (t) => {
  // atomic.rs is tokio's case: the second file has modules and paths of its own.
  const { edges, missing, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod atomic;\nmod sys;\n',
    'src/atomic.rs': 'cfg_has_atomic_u64! {\n    #[path = "atomic_native.rs"]\n    mod imp;\n}\ncfg_not_has_atomic_u64! {\n    #[path = "atomic_as_mutex.rs"]\n    mod imp;\n}\npub(crate) use imp::AtomicU64;\n',
    'src/atomic_native.rs': 'pub struct AtomicU64;\n',
    'src/atomic_as_mutex.rs': 'cfg_has_const_mutex_new! {\n    #[path = "static_const_new.rs"]\n    mod static_macro;\n}\ncfg_not_has_const_mutex_new! {\n    #[path = "static_once_cell.rs"]\n    mod static_macro;\n}\npub(crate) use static_macro::StaticAtomicU64;\npub struct AtomicU64;\n',
    'src/static_const_new.rs': 'pub struct StaticAtomicU64;\n',
    'src/static_once_cell.rs': 'pub struct StaticAtomicU64;\n',
    'src/sys.rs': 'cfg_if::cfg_if! {\n    if #[cfg(unix)] { #[path = "sys/unix.rs"] mod imp; } else { #[path = "sys/other.rs"] mod imp; }\n}\npub use imp::*;\n',
    'src/sys/unix.rs': 'pub fn name() {}\n',
    'src/sys/other.rs': 'pub fn name() {}\n',
  })
  t.assert.deepStrictEqual([missing, unresolvedCrates], [[], []]) // `static_macro` is a module, not a crate
  // No definition of the gate macros here: which variant a path means is each's, under its gate.
  const imp = { 'cfg_has_atomic_u64!': 'src/atomic_native.rs', 'cfg_not_has_atomic_u64!': 'src/atomic_as_mutex.rs' }
  t.assert.deepStrictEqual(edges('src/atomic.rs'), { 'mod imp': imp, 'imp::AtomicU64': imp })
  // The second variant's own declarations and paths resolve: it is in the module tree.
  const staticMacro = { 'cfg_has_const_mutex_new!': 'src/static_const_new.rs', 'cfg_not_has_const_mutex_new!': 'src/static_once_cell.rs' }
  t.assert.deepStrictEqual(edges('src/atomic_as_mutex.rs'), { 'mod static_macro': staticMacro, 'static_macro::StaticAtomicU64': staticMacro })
  // The `else` branch is keyed by what it means: the earlier cfg not holding.
  t.assert.deepStrictEqual(edges('src/sys.rs'), { 'mod imp': { unix: 'src/sys/unix.rs', 'not(unix)': 'src/sys/other.rs' }, imp: 'src/sys/unix.rs' })
})

test('buildRustTree prefers a mod file to an inline module of the same name whatever the declaration order, nested mods included', (t) => {
  const { edges, missing } = treeOf({
    'src/lib.rs': '#[cfg(not(unix))]\nmod imp { mod inner; pub fn f() {} }\n#[cfg(unix)]\nmod imp;\nmod user;\n',
    'src/imp.rs': 'pub fn f() {}\n',
    'src/imp/inner.rs': '',
    'src/user.rs': 'use crate::imp::f;\n',
  })
  t.assert.deepStrictEqual(missing, [])
  // The file is the module in the tree; the path means either, each under its cfg.
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::imp::f': { unix: 'src/imp.rs', 'not(unix)': 'src/lib.rs' } })
})

test('buildRustTree prefers a mod file to an inline module of the same name, and the variant an import was followed in', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': '#[cfg(unix)]\nmod imp;\n#[cfg(not(unix))]\nmod imp { pub fn f() {} }\n#[cfg_attr(unix, path = "sys/unix.rs")]\n#[cfg_attr(windows, path = "sys/windows.rs")]\nmod sys;\nmod user;\nmod u;\nmod w;',
    'src/imp.rs': 'pub fn f() {}\n',
    'src/sys/unix.rs': 'pub use crate::u::Handle;\nfn f() { helper::go(); }\nuse crate::u::helper;\n',
    'src/sys/windows.rs': 'pub use crate::w::Handle;\npub use crate::w::Other;\nfn f() { helper::go(); }\nuse crate::w::helper;\n',
    'src/u.rs': 'pub struct Handle;\npub mod helper { pub fn go() {} }\n',
    'src/w.rs': 'pub struct Handle;\npub struct Other;\npub mod helper { pub fn go() {} }\n',
    'src/user.rs': 'use crate::imp::f;\nuse crate::sys::Handle;\nuse crate::sys::Other;\n',
  })
  t.assert.deepStrictEqual(edges('src/lib.rs')['mod sys'], { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs' })
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::imp::f': { unix: 'src/imp.rs', 'not(unix)': 'src/lib.rs' },
    'crate::sys::Handle': { unix: 'src/u.rs', windows: 'src/w.rs' }, // each variant's import, under its cfg
    'crate::sys': 'src/sys/unix.rs', // the module the paths went through, in the file whose import was followed first
    'crate::sys::Other': 'src/w.rs', // only windows.rs binds `Other`: its import is the one followed
  })
  // A path anchored on the module's own import names no module of its own, so has no edge to one.
  t.assert.deepStrictEqual(edges('src/sys/windows.rs'), { 'crate::w::Handle': 'src/w.rs', 'crate::w::Other': 'src/w.rs', 'helper::go': 'src/w.rs', 'crate::w::helper': 'src/w.rs' })
})

test('buildRustTree follows a mod inside a macro body when its file exists and tolerates it when it does not', async (t) => {
  // cfg_if!'s modules are bundled; serde_with's guide "modules" have only .md docs, never .rs files.
  const { sources, missing, warnings, edges } = await treeOfProject('macro-mods', 'src/main.rs', { roots: ['src/main.rs'] })
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['src/imp_other.rs', 'src/imp_unix.rs', 'src/main.rs', 'src/real.rs'])
  t.assert.deepStrictEqual([missing, warnings], [[], []])
  t.assert.deepStrictEqual(edges('src/main.rs'), {
    'mod imp_unix': 'src/imp_unix.rs',
    'mod imp_other': 'src/imp_other.rs',
    'mod real': 'src/real.rs',
    imp_unix: 'src/imp_unix.rs',
    imp_other: 'src/imp_other.rs',
    'imp::go': { unix: 'src/imp_unix.rs', 'not(unix)': 'src/imp_other.rs' },
    'real::r': 'src/real.rs',
  })
})

test('buildRustTree skips test/doc-only code: no files, no edges, no dev-dep pull-in', async (t) => {
  const { sources, missing, warnings, unresolvedCrates, edges } = await treeOfProject('cfg-test', 'src/lib.rs', { roots: ['src/lib.rs'], baseDir: fixturePath('rust-bundle/cfg-test') })
  // maybe.rs sits behind `any(test, feature = "extra")`: `extra` is declared and off, so it is dead too.
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['src/backend.rs', 'src/lib.rs', 'src/real.rs', 'src/sys/unix.rs', 'src/sys/windows.rs', 'vendor/serde/src/lib.rs'])
  t.assert.deepStrictEqual([missing, warnings, unresolvedCrates], [[], [], []]) // proptest/quickcheck are reached from test code only
  t.assert.deepStrictEqual(edges('src/lib.rs'), {
    'use serde': 'vendor/serde/src/lib.rs',
    'mod real': 'src/real.rs',
    'mod sys': { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs' }, // same-name cfg-exclusive declarations, merged
    'mod backend': 'src/backend.rs', // the `test` path variant is dropped
    'real::go': 'src/real.rs',
    'sys::name': { unix: 'src/sys/unix.rs', windows: 'src/sys/windows.rs' },
    'backend::b': 'src/backend.rs',
  })
})

test('collectRustFilesFromDisk keeps the modules after a dead field, variant or arm, in and out of inline modules', async (t) => {
  const { sources, missing, edges } = await treeOfProject('dead-fields', 'src/lib.rs', { roots: ['src/lib.rs'], baseDir: fixturePath('rust-bundle/dead-fields') })
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), [
    'src/after_enum.rs', 'src/after_fn.rs', 'src/after_tuple.rs', 'src/client.rs', 'src/imp/server.rs', 'src/last.rs', 'src/lib.rs',
  ])
  t.assert.deepStrictEqual(missing, [])
  t.assert.equal(edges('src/lib.rs')['mod imp::server'], 'src/imp/server.rs')
})

test('buildRustTree records an unresolvable mod declaration in `missing`', async (t) => {
  const { sources, missing, warnings, edges } = await treeOfProject('missing-mod', 'src/main.rs')
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['src/main.rs', 'src/real.rs'])
  t.assert.deepStrictEqual(edges('src/main.rs'), { 'mod real': 'src/real.rs', 'real::y': 'src/real.rs' })
  t.assert.deepStrictEqual(missing, [{ spec: 'mod gone', from: 'src/main.rs' }])
  t.assert.deepStrictEqual(warnings, ['[loader.rust] Missing module: gone from src/main.rs'])
})

// The one file of a crate, none of whose mods has a file -> the ones missing.
for (const [behaviour, file, source, gone] of [
  ['flags an unconditional #[path] that escapes the bundle root as missing', 'src/main.rs', '#[path = "../../outside.rs"]\nmod evil;\n', ['mod evil']],
  ['does not flag a cfg-gated mod with no file as missing', 'src/lib.rs', '#[cfg(feature = "x")]\nmod extra;\npub fn f() {}\n', []],
  ['flags an unconditional mod under a non-gating cfg_attr as missing, and one under not(test) too', 'src/lib.rs', '#[cfg_attr(docsrs, doc(cfg(feature = "x")))]\npub mod gone;\n#[cfg(not(test))]\nmod also_gone;\n', ['mod gone', 'mod also_gone']],
]) {
  test(`buildRustTree ${behaviour}`, (t) => {
    const { missing, edges } = treeOf({ [file]: source }, { roots: [] })
    t.assert.deepStrictEqual(missing, gone.map((spec) => ({ spec, from: file })))
    t.assert.deepStrictEqual(edges(file), {})
  })
}

// --- tree: imports, re-exports and globs ---

test('buildRustTree follows pub use re-exports and #[macro_export] macros, so `$crate::` paths land where the item lives', (t) => {
  // The layout of bitflags.
  const { edges, missing } = treeOf({
    'src/lib.rs': [
      'pub mod __private {',
      '    pub use crate::{external::__private::*, traits::__private::*};',
      '}',
      'pub use external::*;',
      'mod external;',
      'mod traits;',
    ].join('\n'),
    'src/external.rs': [
      'pub(crate) mod __private {',
      '    pub use serde_core as serde;',
      '}',
      'pub mod serde;',
      '#[macro_export]',
      'macro_rules! __impl_external {',
      '    () => {',
      '        $crate::__impl_external_serde! {}',
      '        impl $crate::__private::serde::Serialize for X { fn f() { $crate::serde::serialize() } }',
      '        $crate::__private::core::result::Result::Ok(())',
      '    };',
      '}',
      '#[macro_export]',
      'macro_rules! __impl_external_serde { () => {} }',
    ].join('\n'),
    'src/external/serde.rs': 'pub fn serialize() {}\n',
    'src/traits.rs': 'pub(crate) mod __private {\n    pub use core;\n}\n',
    'vendor/serde_core/src/lib.rs': 'pub trait Serialize {}\n',
  })
  t.assert.deepStrictEqual(missing, [])
  t.assert.deepStrictEqual(edges('src/external.rs'), {
    'mod serde': 'src/external/serde.rs',
    'crate::serde::serialize': 'src/external/serde.rs', // through the root's `pub use external::*`
    'use serde_core': 'vendor/serde_core/src/lib.rs', // `crate::__private::serde::Serialize`, through two re-exports
    // `core` is bound by traits.rs's `pub use core;`, reached through the root's glob: the sysroot item lives there,
    // as far as the bundle knows.
    'crate::__private::core::result::Result::Ok': 'src/traits.rs',
    // `$crate::__impl_external_serde!` is defined in this very file: no self edge.
  })
  t.assert.deepStrictEqual(edges('src/lib.rs'), {
    'crate::external::__private': 'src/external.rs',
    'crate::traits::__private': 'src/traits.rs',
    external: 'src/external.rs',
    'mod external': 'src/external.rs',
    'mod traits': 'src/traits.rs',
  })
})

test('buildRustTree keeps a path whose re-export chain leaves the bundle on the last module that bound it', (t) => {
  // serde's case: `Result` is core's, re-exported by the `lib` module, and by private/mod.rs from there.
  const { edges } = treeOf({
    'src/lib.rs': 'mod lib {\n    mod core { pub use core::*; }\n    pub use self::core::result;\n}\n#[path = "private/mod.rs"]\npub mod __private;\nmod macros;\nmod other;',
    'src/private/mod.rs': 'pub use crate::lib::result::Result::{self, Err, Ok};\npub use thiserror_impl::Error;\n',
    'src/macros.rs': 'macro_rules! forward { () => { $crate::__private::Result::Ok(()); $crate::__private::Error } }\n',
    'src/other.rs': 'fn f() -> crate::__private::Result<()> { todo!() }\n',
  })
  t.assert.deepStrictEqual(edges('src/macros.rs'), {
    // Bound by the `lib` module's `pub use self::core::result` (its `core::*` glob into the sysroot can't place
    // `result`): an item of lib.rs, as far as the bundle knows.
    'crate::__private::Result::Ok': 'src/lib.rs',
    // Bound by private/mod.rs's import from a crate that isn't vendored: an item there.
    'crate::__private::Error': 'src/private/mod.rs',
  })
  // With nothing else pointing at private/mod.rs, the `__private` module the path went through is recorded.
  t.assert.deepStrictEqual(edges('src/other.rs'), { 'crate::__private::Result': 'src/lib.rs', 'crate::__private': 'src/private/mod.rs' })
})

test('buildRustTree records the module a path went through when its import leads on elsewhere and nothing else points there', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod util;\nmod types;\nmod user;\nmod other;\n',
    'src/util.rs': 'pub use serde_core as serde;\npub use crate::types::Thing;\npub fn helper() {}\n',
    'src/types.rs': 'pub struct Thing;\n',
    'src/user.rs': 'use crate::util::serde::Serialize;\nuse crate::util::Thing;\n',
    'src/other.rs': 'use crate::util::Thing;\nuse crate::util::helper;\n',
    'vendor/serde_core/src/lib.rs': 'pub trait Serialize {}\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'use serde_core': 'vendor/serde_core/src/lib.rs', // where `util::serde` leads
    'crate::util::Thing': 'src/types.rs', // where `util::Thing` leads
    'crate::util': 'src/util.rs', // the module both went through, which nothing else here names
  })
  // `crate::util::helper` already points at util.rs: no prefix edge needed.
  t.assert.deepStrictEqual(edges('src/other.rs'), { 'crate::util::Thing': 'src/types.rs', 'crate::util::helper': 'src/util.rs' })
})

test('buildRustTree records no via edge for the crate root, however the path reaches it', (t) => {
  // quote's ext.rs: `use super::ToTokens;` with `pub use to_tokens::ToTokens;` in lib.rs.
  const { edges } = treeOf({
    'src/lib.rs': 'mod to_tokens;\nmod ext;\nmod runtime;\npub use to_tokens::ToTokens;\npub mod __private { pub use crate::runtime::push_ident; }\n',
    'src/to_tokens.rs': 'pub trait ToTokens {}\n',
    'src/runtime.rs': 'pub fn push_ident() {}\n',
    'src/ext.rs': 'use super::ToTokens;\nuse crate::__private::push_ident;\n',
  })
  t.assert.deepStrictEqual(edges('src/ext.rs'), { 'super::ToTokens': 'src/to_tokens.rs', 'crate::__private::push_ident': 'src/runtime.rs' })
})

test('buildRustTree anchors a path on the module\'s own imports: a `use`d name, or one a glob re-export provides', (t) => {
  // typenum re-exports its `consts` so, and libc `linux`, a module of `uapi`.
  const { edges, missing, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod gen;\nmod uapi;\nmod user;\npub use gen::consts;\npub use consts::*;\npub use uapi::*;\npub use linux::types::*;',
    'src/gen.rs': 'pub mod consts;\n',
    'src/gen/consts.rs': 'pub struct U1;\n',
    'src/uapi.rs': 'pub(crate) mod linux;\n',
    'src/uapi/linux.rs': 'pub mod types;\n',
    'src/uapi/linux/types.rs': 'pub type Foo = u8;\n',
    'src/user.rs': 'use crate::consts::U1;\nuse crate::linux::types::Foo;\nuse crate::U1 as Root;\n',
  })
  t.assert.deepStrictEqual([missing, unresolvedCrates], [[], []]) // neither is a crate
  t.assert.deepStrictEqual(edges('src/lib.rs'), {
    'mod gen': 'src/gen.rs',
    'mod uapi': 'src/uapi.rs',
    'mod user': 'src/user.rs',
    'gen::consts': 'src/gen/consts.rs',
    consts: 'src/gen/consts.rs', // through this module's own `pub use gen::consts`
    uapi: 'src/uapi.rs',
    'linux::types': 'src/uapi/linux/types.rs', // `linux` through `pub use uapi::*`
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::consts::U1': 'src/gen/consts.rs',
    'crate::linux::types::Foo': 'src/uapi/linux/types.rs',
    'crate::U1': 'src/gen/consts.rs', // an item behind a glob: the module defining it, through `pub use consts::*`
  })
})

test('buildRustTree honours restricted visibility on re-exports', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\n',
    'src/a.rs': 'pub mod inner;\npub mod other;\npub(self) use crate::c::Priv;\npub(super) use crate::c::ToParent;\npub(in crate::a) use crate::c::InA;\nfn f() { Priv::new(); }\n',
    'src/a/inner.rs': 'use super::InA;\nuse super::Priv;\nuse crate::a::ToParent;\n',
    'src/a/other.rs': 'use super::InA;\n',
    'src/b.rs': 'use crate::a::ToParent as T;\nuse crate::a::InA as I;\nuse crate::a::Priv as P;\n',
    'src/c.rs': 'pub struct Priv;\npub struct ToParent;\npub struct InA;\n',
  })
  // Inside `a`: everything (`super` is the module whose imports the paths went through).
  t.assert.deepStrictEqual(edges('src/a/inner.rs'), { 'super::InA': 'src/c.rs', 'super::Priv': 'src/c.rs', 'crate::a::ToParent': 'src/c.rs', super: 'src/a.rs' })
  t.assert.deepStrictEqual(edges('src/a/other.rs'), { 'super::InA': 'src/c.rs', super: 'src/a.rs' })
  // From b, a sibling of a: only what `pub(super)`, the root, lets out; the other two are a's own, as far as b can see.
  t.assert.deepStrictEqual(edges('src/b.rs'), { 'crate::a::ToParent': 'src/c.rs', 'crate::a::InA': 'src/a.rs', 'crate::a::Priv': 'src/a.rs' })
})

test('buildRustTree lets a glob provide a name only from a module of this crate that has it', (t) => {
  // What a glob into the sysroot or into a crate that isn't in-tree brings in can't be told: it claims nothing.
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\nmod user;\npub use a::*;\npub use b::*;\npub use std::io::prelude::*;\npub use rayon::prelude::*;',
    'src/a.rs': 'pub mod inner;\npub use crate::c::Item;\npub struct Own;\n',
    'src/a/inner.rs': 'pub fn f() {}\n',
    'src/b.rs': 'use core::arch::x86_64::*;\nfn f() { serde::to_string(); _mm_pause(); }\nmod imp { use super::*; use serde_json::json; }\n',
    'src/c.rs': 'pub struct Item;\n',
    'src/user.rs': 'use crate::Item;\nuse crate::inner::f;\nuse crate::Own;\nuse crate::Read;\nuse serde::Serialize;\n',
    'vendor/serde/src/lib.rs': 'pub trait Serialize {}\n',
  })
  t.assert.deepStrictEqual(edges('src/b.rs'), { 'use serde': 'vendor/serde/src/lib.rs' }) // `use core::arch::x86_64::*` hides nothing
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::Item': 'src/c.rs', // through `pub use a::*`, then a's `pub use crate::c::Item`
    'crate::inner::f': 'src/a/inner.rs', // through `pub use a::*`: a child module of a
    'crate::Own': 'src/a.rs', // through `pub use a::*`: a struct a.rs defines
    'crate::Read': 'src/lib.rs', // from the sysroot, through `pub use std::io::prelude::*`
    'use serde': 'vendor/serde/src/lib.rs',
  })
  t.assert.deepStrictEqual(unresolvedCrates, ['rayon', 'serde_json'])
})

test('buildRustTree places an item a module defines behind a glob, before a later glob\'s re-export of the name', (t) => {
  // libc's case: fuchsia defines `sigset_t` (inside its `s! { … }`), unix re-exports one.
  const { edges } = treeOf({
    'src/lib.rs': 'mod fuchsia;\nmod unix;\nmod user;\npub use crate::fuchsia::*;\npub use crate::unix::*;\n',
    'src/fuchsia.rs': 's! { pub struct sigset_t { bits: u64 } }\npub type c_int = i32;\nfn f() { crate::sigset_t::default(); }\n',
    'src/unix.rs': 'pub use self::generic::sigset_t;\nmod generic;\npub const X: crate::c_int = 1;\n',
    'src/unix/generic.rs': 'pub struct sigset_t;\n',
    'src/user.rs': 'use crate::sigset_t;\nuse crate::c_int;\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::sigset_t': 'src/fuchsia.rs', 'crate::c_int': 'src/fuchsia.rs' })
  t.assert.deepStrictEqual(edges('src/unix.rs'), { 'mod generic': 'src/unix/generic.rs', 'self::generic::sigset_t': 'src/unix/generic.rs', 'crate::c_int': 'src/fuchsia.rs' })
  t.assert.deepStrictEqual(edges('src/fuchsia.rs'), {}) // its own struct: no self edge
})

test('buildRustTree keeps a private mod and an impl\'s associated items out of what a glob brings in', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod a;\nmod user;\npub use a::*;\n',
    'src/a.rs': 'mod inner;\npub mod shown;\npub struct S;\nimpl S { pub fn len(&self) -> usize { 0 } pub const N: u8 = 1; type Out = u8; }\nextern "C" { pub fn getpid() -> i32; }\nfn helper() { fn local() {} }\n',
    'src/a/inner.rs': 'pub struct Hidden;\n',
    'src/a/shown.rs': '',
    'src/user.rs': 'use crate::inner::Hidden;\nuse crate::shown;\nuse crate::len;\nuse crate::N;\nuse crate::getpid;\nuse crate::local;\nuse crate::helper;\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::inner::Hidden': 'src/lib.rs', // `mod inner` is private to a: not re-exported by `pub use a::*`
    'crate::shown': 'src/a/shown.rs',
    'crate::len': 'src/lib.rs', // a method, not an item of a
    'crate::N': 'src/lib.rs',
    'crate::getpid': 'src/a.rs', // an `extern "C"` block's fn is the module's
    'crate::local': 'src/lib.rs', // a fn's local item is not
    'crate::helper': 'src/lib.rs', // private
  })
})

test('buildRustTree resolves through several globs of one module, and through each import under its own cfg', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod foo;\nmod b;\nmod user;\npub use foo::a::*;\npub use foo::b::*;\n#[cfg(unix)]\npub use notvendored::X;\n#[cfg(windows)]\npub use crate::b::X;',
    'src/foo.rs': 'pub mod a;\npub mod b;\n',
    'src/foo/a.rs': 'pub struct A;\n',
    'src/foo/b.rs': 'pub mod deep;\n',
    'src/foo/b/deep.rs': '',
    'src/b.rs': 'pub struct X;\n',
    'src/user.rs': 'use crate::deep::D;\nuse crate::X;\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::deep::D': 'src/foo/b/deep.rs', // `deep` through the second glob
    // Under unix `notvendored::X`, of a crate that isn't in-tree: lib.rs's, as far as the bundle knows.
    'crate::X': { unix: 'src/lib.rs', windows: 'src/b.rs' },
  })
})

test('buildRustTree resolves `self::` paths and glob-provided names in a cfg-variant file through that file\'s own imports', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': '#[cfg_attr(unix, path = "sys/unix.rs")]\n#[cfg_attr(windows, path = "sys/windows.rs")]\nmod sys;\nmod u;\nmod w;\n',
    'src/sys/unix.rs': 'use crate::u::Handle;\nuse crate::u::*;\nfn f() { self::Handle::new(); self::helper::go(); }\n',
    'src/sys/windows.rs': 'use crate::w::Handle;\nuse crate::w::*;\nfn f() { self::Handle::new(); self::helper::go(); }\n',
    'src/u.rs': 'pub struct Handle;\npub mod helper { pub fn go() {} }\n',
    'src/w.rs': 'pub struct Handle;\npub mod helper { pub fn go() {} }\n',
  })
  t.assert.deepStrictEqual(edges('src/sys/unix.rs'), { 'crate::u::Handle': 'src/u.rs', 'crate::u': 'src/u.rs', 'self::Handle::new': 'src/u.rs', 'self::helper::go': 'src/u.rs' })
  t.assert.deepStrictEqual(edges('src/sys/windows.rs'), { 'crate::w::Handle': 'src/w.rs', 'crate::w': 'src/w.rs', 'self::Handle::new': 'src/w.rs', 'self::helper::go': 'src/w.rs' })
})

test('buildRustTree resolves a glob written in a platform file beside a glob of its parent', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod sys;\n',
    'src/sys.rs': 'mod helpers;\n#[cfg(unix)] #[path = "sys/u.rs"] mod imp;\n#[cfg(windows)] #[path = "sys/w.rs"] mod imp;\npub use self::imp::*;\n',
    'src/sys/helpers.rs': 'pub struct Thing;\n',
    'src/sys/u.rs': 'use super::*;\npub use helpers::*;\npub fn u() -> helpers::Thing { helpers::Thing }\n',
    'src/sys/w.rs': 'pub fn w() {}\n',
  })
  t.assert.deepStrictEqual(edges('src/sys/u.rs'), { super: 'src/sys.rs', helpers: 'src/sys/helpers.rs', 'helpers::Thing': 'src/sys/helpers.rs' })
  t.assert.deepStrictEqual(edges('src/sys/w.rs'), {})
})

test('buildRustTree follows a path through every module a segment may name: aliases, glob-reached modules, a module beside an alias', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': '#[cfg(windows)]\nmod windows;\n#[cfg(unix)]\nmod unix;\n#[cfg(windows)]\nuse windows as imp;\n#[cfg(unix)]\nuse unix as imp;\nmod sys;\nmod user;\n',
    'src/sys.rs': '#[cfg(windows)]\npub use crate::windows::*;\n#[cfg(unix)]\npub use crate::unix::*;\n',
    'src/unix.rs': 'pub mod net { pub struct X; }\npub struct X;\n',
    'src/windows.rs': 'pub mod net { pub struct X; }\npub struct X;\n',
    'src/user.rs': 'fn f(_: crate::imp::X, _: crate::sys::net::X) {}\n',
  })
  t.assert.deepStrictEqual(candidates(edges('src/user.rs')['crate::imp::X']), ['src/unix.rs', 'src/windows.rs'])
  t.assert.deepStrictEqual(candidates(edges('src/user.rs')['crate::sys::net::X']), ['src/unix.rs', 'src/windows.rs'])
  // A unix build takes the alias, any other the module beside it.
  const beside = treeOf({
    'src/lib.rs': '#[cfg(not(unix))]\nmod sys;\nmod fallback;\n#[cfg(unix)]\nuse fallback as sys;\nfn g() { sys::X::f() }\n',
    'src/sys.rs': 'pub struct X;\n',
    'src/fallback.rs': 'pub struct X;\n',
  })
  t.assert.deepStrictEqual(candidates(beside.edges('src/lib.rs')['sys::X::f']), ['src/fallback.rs', 'src/sys.rs'])
})

test('buildRustTree stops at a module alternative it is already following: a glob bringing up `util::util` beside a cfg-gated `mod util`', (t) => {
  const inMac = (use, inner, cfg = '#[cfg(not(windows))]\n') => treeOf({
    'src/main.rs': 'mod mac;\nfn main() { mac::util::util::helper() }\n',
    'src/mac/mod.rs': `${cfg}mod util;\npub use ${use}::*;\n`,
    'src/mac/util.rs': `${inner} mod util;\n`,
    'src/mac/util/util.rs': 'pub fn helper() {}\n',
  }, { roots: ['src/main.rs'] })
  for (const { edges, missing } of [inMac('util', 'pub'), inMac('self::util', 'pub'), inMac('util', 'pub(crate)'), inMac('util', 'pub', '')]) {
    t.assert.deepStrictEqual(missing, [])
    t.assert.equal(edges('src/main.rs')['mod mac'], 'src/mac/mod.rs')
    t.assert.equal(edges('src/mac/mod.rs')['mod util'], 'src/mac/util.rs')
    t.assert.equal(edges('src/mac/util.rs')['mod util'], 'src/mac/util/util.rs')
    t.assert.ok(candidates(edges('src/main.rs')['mac::util::util::helper']).includes('src/mac/util/util.rs'))
  }
  // Each of two modules is the other's alternative: unix takes `a` and its `a::b`, windows `b` and its `b::a`.
  const user = treeOf({
    'src/lib.rs': '#[cfg(unix)]\nmod a;\n#[cfg(windows)]\nmod b;\n#[cfg(unix)]\npub use a::*;\n#[cfg(windows)]\npub use b::*;\nmod user;\n',
    'src/a.rs': 'pub mod b;\npub struct X;\n',
    'src/a/b.rs': 'pub struct X;\n',
    'src/b.rs': 'pub mod a;\npub struct X;\n',
    'src/b/a.rs': 'pub struct X;\n',
    'src/user.rs': 'fn f(_: crate::a::X, _: crate::b::X) {}\n',
  }).edges('src/user.rs')
  for (const [spec, files] of [['crate::a::X', ['src/a.rs', 'src/b/a.rs']], ['crate::b::X', ['src/a/b.rs', 'src/b.rs']]]) {
    const got = candidates(user[spec])
    t.assert.deepStrictEqual(files.filter((file) => !got.includes(file)), [], `${spec}: ${got}`)
  }
})

test('buildRustTree follows a module alternative again once the path has moved on from it', (t) => {
  // Neither unix nor `q`: q is sys::foo, sys is other, other::foo is sys::imp, and sys is other again: other::imp.
  const { edges } = treeOf({
    'src/lib.rs': '#[cfg(feature = "q")]\nmod q;\n#[cfg(not(feature = "q"))]\nuse sys::foo as q;\n#[cfg(unix)]\nmod sys;\n#[cfg(not(unix))]\nuse other as sys;\nmod other;\nmod user;\n',
    'src/q.rs': 'pub struct X;\n',
    'src/sys.rs': 'pub mod foo;\npub mod imp;\n',
    'src/sys/foo.rs': 'pub struct X;\n',
    'src/sys/imp.rs': 'pub struct X;\n',
    'src/other.rs': '#[cfg(feature = "foo")]\npub mod foo;\n#[cfg(not(feature = "foo"))]\npub use crate::sys::imp as foo;\npub mod imp;\n',
    'src/other/foo.rs': 'pub struct X;\n',
    'src/other/imp.rs': 'pub struct X;\n',
    'src/user.rs': 'fn f(_: crate::q::X) {}\n',
  })
  t.assert.deepStrictEqual(candidates(edges('src/user.rs')['crate::q::X']), ['src/other/foo.rs', 'src/other/imp.rs', 'src/q.rs', 'src/sys/foo.rs', 'src/sys/imp.rs'])
})

test('buildRustTree answers through an import cycle the same whichever side is asked first', (t) => {
  // Asking b for X walks b → a → (b again: cut) → a's `X`; the a-closure settled while b was still open must not be
  // saved short of b, or the later `a::Y`, found only through b, would miss.
  const sources = {
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\nmod d;\nmod first;\nmod second;\n',
    'src/a.rs': 'pub use crate::b::*;\npub use crate::c::X;\n',
    'src/b.rs': 'pub use crate::a::*;\npub use crate::d::Y;\n',
    'src/c.rs': 'pub struct X;\n',
    'src/d.rs': 'pub struct Y;\n',
    'src/first.rs': 'use crate::b::X;\nuse crate::a::Y;\nuse crate::a::X;\nuse crate::b::Y;\n',
    'src/second.rs': 'use crate::a::Y;\nuse crate::b::X;\n',
  }
  // `crate::a` and `crate::b` are the modules the paths went through.
  const want = { 'crate::b::X': 'src/c.rs', 'crate::a::Y': 'src/d.rs', 'crate::a::X': 'src/c.rs', 'crate::b::Y': 'src/d.rs', 'crate::b': 'src/b.rs', 'crate::a': 'src/a.rs' }
  t.assert.deepStrictEqual(treeOf(sources).edges('src/first.rs'), want)
  // The other order of first questions.
  t.assert.deepStrictEqual(treeOf({ ...sources, 'src/lib.rs': 'mod a;\nmod b;\nmod c;\nmod d;\nmod second;\nmod first;\n' }).edges('src/first.rs'), want)
  // Three modules in a ring, the item two hops away.
  const ring = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\nmod user;\n',
    'src/a.rs': 'pub use crate::b::*;\npub struct A;\n',
    'src/b.rs': 'pub use crate::c::*;\npub struct B;\n',
    'src/c.rs': 'pub use crate::a::*;\npub struct C;\n',
    'src/user.rs': 'use crate::b::A;\nuse crate::a::C;\nuse crate::c::B;\nuse crate::a::B;\nuse crate::b::C;\nuse crate::c::A;\n',
  })
  t.assert.deepStrictEqual(ring.edges('src/user.rs'), {
    'crate::b::A': 'src/a.rs', 'crate::a::C': 'src/c.rs', 'crate::c::B': 'src/b.rs', 'crate::a::B': 'src/b.rs', 'crate::b::C': 'src/c.rs', 'crate::c::A': 'src/a.rs',
  })
  // A name found only around the cycle: `a::X` through b, whose glob comes back through a.
  const around = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\nmod user;\n',
    'src/a.rs': 'pub use crate::b::*;\npub use crate::c::*;\n',
    'src/b.rs': 'pub use crate::a::inner::*;\n',
    'src/c.rs': 'pub mod inner { pub struct X; }\n',
    'src/user.rs': 'use crate::a::X;\nuse crate::b::X as Y;\n',
  })
  t.assert.deepStrictEqual(around.edges('src/user.rs'), { 'crate::a::X': 'src/c.rs', 'crate::b::X': 'src/c.rs', 'crate::a': 'src/a.rs', 'crate::b': 'src/b.rs' })
})

test('buildRustTree drops the answers imports gave on top of a short closure when the cycle is resolved', (t) => {
  // The root's `pub use child::run;` is asked first, while child's glob closure is still short of the cycle through b.
  const { edges } = treeOf({
    'src/lib.rs': 'mod child;\nmod b;\nmod c;\npub use child::run;\nmod user;\n',
    'src/child.rs': 'pub use crate::b::*;\npub use crate::c::*;\n',
    'src/b.rs': 'pub use crate::child::inner::*;\n',
    'src/c.rs': 'pub mod inner { pub fn run() {} }\n',
    'src/user.rs': 'fn f() { crate::run(); crate::child::run(); }\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::run': 'src/c.rs', 'crate::child::run': 'src/c.rs', 'crate::child': 'src/child.rs' })
})

test('buildRustTree resolves through a dense cycle of cfg-gated globs in time: each module globbing every other', (t) => {
  // Every path through the cycle is a distinct `any(…)` of cfgs, of which only those that tell anything apart are kept.
  const modules = [0, 1, 2, 3, 4, 5]
  const sources = {
    'src/lib.rs': [
      ...modules.map((k) => `pub mod m${k};\n`),
      ...modules.flatMap((k) => modules.map((j) => `pub use crate::m${k}::item${j} as u${k * modules.length + j};\n`)),
    ].join(''),
  }
  for (const k of modules) {
    const others = modules.filter((j) => j !== k)
    sources[`src/m${k}.rs`] = `${others.map((j) => `#[cfg(feature = "f${k}_${j}")]\npub use crate::m${j}::*;\n`).join('')}pub fn item${k}() {}\n`
  }
  const started = performance.now()
  const { edges } = treeOf(sources)
  t.assert.ok(performance.now() - started < 10_000, `${Math.round(performance.now() - started)} ms`)
  t.assert.equal(edges('src/lib.rs')['crate::m0::item0'], 'src/m0.rs')
})

// `count` modules, each importing X from the `from` after it under a cfg of its own, beside an own `X`; `main` uses it.
const importCycle = (count, from, { main = 'fn f(_: crate::m0::X) {}', own = () => 'pub struct X;' } = {}) => {
  const modules = Array.from({ length: count }, (_, k) => k)
  const sources = { 'src/lib.rs': `${modules.map((k) => `mod m${k};\n`).join('')}${main}\n` }
  for (const k of modules) {
    const others = modules.slice(1, from + 1).map((n) => (k + n) % count)
    sources[`src/m${k}.rs`] = `${others.map((j) => `#[cfg(feature = "f${k}_${j}")]\npub use crate::m${j}::X;\n`).join('')}#[cfg(feature = "own${k}")]\n${own(k)}\n`
  }
  const started = performance.now()
  const { edges } = treeOf(sources)
  return { edges, ms: Math.round(performance.now() - started) }
}

test('buildRustTree resolves through a dense cycle of cfg-gated named imports in time, to what a small one resolves to', (t) => {
  const small = importCycle(4, 3)
  const expected = { 'feature = "f1_2"': 'src/m0.rs', 'feature = "own1"': 'src/m1.rs' }
  t.assert.deepStrictEqual(small.edges('src/lib.rs')['crate::m0::X'], expected)
  // The sparser one first: walked along every path it takes seconds, to fail by; the full one is not done in a minute.
  for (const [count, from] of [[8, 3], [9, 8]]) {
    const { edges, ms } = importCycle(count, from)
    t.assert.ok(ms < 3000, `${count} modules, each importing from ${from}: ${ms} ms`)
    t.assert.deepStrictEqual(edges('src/lib.rs')['crate::m0::X'], expected)
  }
})

test('buildRustTree looks through a dense import cycle in time for what little of it answers: a macro, or a type beside fns', (t) => {
  const inTime = ({ edges, ms }) => {
    t.assert.ok(ms < 3000, `${ms} ms`)
    return edges('src/lib.rs')
  }
  // All imports but those of the last module lead to types, which are no `X!`; without that one, all of them.
  const macroIn = (last) => ({ main: 'fn f() { crate::m0::X!(); }', own: (k) => (k === last ? 'macro_rules! X { () => {} }\npub(crate) use X;' : 'pub struct X;') })
  for (const [count, from] of [[8, 3], [9, 8]]) {
    inTime(importCycle(count, from, macroIn(null)))
    t.assert.equal(inTime(importCycle(count, from, macroIn(count - 1)))['crate::m0::X!'], `src/m${count - 1}.rs`)
    // `X::new` is of a type: a `fn X` doesn't lead it.
    const typeIn = (last) => ({ main: 'fn f() { crate::m0::X::new(); }', own: (k) => (k === last ? 'pub struct X;' : 'pub fn X() {}') })
    inTime(importCycle(count, from, typeIn(null)))
    t.assert.ok(candidates(inTime(importCycle(count, from, typeIn(count - 1)))['crate::m0::X::new']).includes(`src/m${count - 1}.rs`))
  }
})

// --- tree: which of several candidates, by their cfgs ---

test('buildRustTree keeps a path under one platform out of the other platforms\' files', (t) => {
  // libc's case: a file under `unix` asking for `crate::c_int` means unix's, not fuchsia's or windows'.
  const { edges } = treeOf({
    'src/lib.rs': 'mod user;\ncfg_if! {\n  if #[cfg(windows)] { mod windows; pub use windows::*; }\n  else if #[cfg(target_os = "fuchsia")] { mod fuchsia; pub use fuchsia::*; }\n  else if #[cfg(unix)] { mod unix; pub use unix::*; }\n}',
    'src/windows.rs': 'pub type c_int = i32;\npub struct sigset_t;\n',
    'src/fuchsia.rs': 'pub type c_int = i32;\ns! { pub struct sigset_t { x: u8 } }\n',
    'src/unix.rs': 'pub type c_int = i32;\nmod linux;\npub use self::linux::sigset_t;\nfn f() { crate::sigset_t::default(); }\n',
    'src/unix/linux.rs': 'pub struct sigset_t;\nuse crate::c_int;\n',
    'src/user.rs': 'use crate::c_int;\nuse crate::sigset_t;\n',
  })
  t.assert.deepStrictEqual(edges('src/unix/linux.rs'), { 'crate::c_int': 'src/unix.rs' })
  t.assert.deepStrictEqual(edges('src/unix.rs'), { 'mod linux': 'src/unix/linux.rs', 'self::linux::sigset_t': 'src/unix/linux.rs', 'crate::sigset_t::default': 'src/unix/linux.rs' })
  // A file under no platform cfg means every platform's, not the first written.
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::c_int': { windows: 'src/windows.rs', 'target_os = "fuchsia"': 'src/fuchsia.rs', unix: 'src/unix.rs' },
    'crate::sigset_t': { windows: 'src/windows.rs', 'target_os = "fuchsia"': 'src/fuchsia.rs', unix: 'src/unix/linux.rs' },
  })
  // mio's case: two `pub use … Waker` in one file, in exclusive `cfg_if!` branches; a file mounted in one means that branch's.
  const mio = treeOf({
    'src/lib.rs': 'mod sys;\n',
    'src/sys.rs': '#[cfg_attr(unix, path = "sys/unix/mod.rs")]\n#[cfg_attr(windows, path = "sys/windows/mod.rs")]\nmod imp;\npub use self::imp::*;\n',
    'src/sys/unix/mod.rs': 'cfg_if! {\n  if #[cfg(mio_unsupported_force_poll_poll)] { mod selector_poll; pub use self::selector_poll::Waker; }\n  else { mod selector_epoll; mod waker; pub use self::waker::Waker; }\n}',
    'src/sys/unix/selector_poll.rs': 'pub struct Waker;\n',
    'src/sys/unix/selector_epoll.rs': 'use crate::sys::Waker;\n',
    'src/sys/unix/waker.rs': 'pub struct Waker;\n',
    'src/sys/windows/mod.rs': 'pub struct Waker;\n',
  })
  t.assert.deepStrictEqual(mio.edges('src/sys/unix/selector_epoll.rs'), { 'crate::sys::Waker': 'src/sys/unix/waker.rs', 'crate::sys': 'src/sys.rs' })
  // tokio's case: a file under one macro-keyed variant of `mod imp` means that variant's items.
  const tokio = treeOf({
    'src/lib.rs': 'mod atomic;\n',
    'src/atomic.rs': 'cfg_has_atomic_u64! {\n    #[path = "atomic_native.rs"]\n    mod imp;\n}\ncfg_not_has_atomic_u64! {\n    #[path = "atomic_as_mutex.rs"]\n    mod imp;\n}\n',
    'src/atomic_native.rs': 'pub struct AtomicU64;\n',
    'src/atomic_as_mutex.rs': 'mod static_macro;\npub struct AtomicU64;\n',
    'src/atomic_as_mutex/static_macro.rs': 'use super::AtomicU64;\nfn f() { crate::atomic::imp::AtomicU64::new(); }\n',
  })
  t.assert.deepStrictEqual(tokio.edges('src/atomic_as_mutex/static_macro.rs'), { 'super::AtomicU64': 'src/atomic_as_mutex.rs', 'crate::atomic::imp::AtomicU64::new': 'src/atomic_as_mutex.rs' })
})

test('buildRustTree checks every hop of an import chain against the asking file\'s cfgs', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod mid;\nmod u;\nmod w;\npub use mid::X;\n#[cfg(unix)] mod user;\n',
    'src/mid.rs': '#[cfg(windows)] pub use crate::w::X;\n#[cfg(unix)] pub use crate::u::X;\n',
    'src/u.rs': 'pub struct X;\n',
    'src/w.rs': 'pub struct X;\n',
    'src/user.rs': 'fn f() { crate::X; }\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::X': 'src/u.rs' })
})

test('buildRustTree keeps a file mounted under several cfgs under any of them, and an any(…) branch out of another target_os', (t) => {
  // libc mounts its `mod linux_l4re_shared` so.
  const { edges } = treeOf({
    'src/lib.rs': 'cfg_if! { if #[cfg(target_os = "linux")] { mod shared; pub use shared::*; } else if #[cfg(target_os = "l4re")] { mod shared; pub use shared::*; } else if #[cfg(target_os = "aix")] { mod aix; pub use aix::*; mod user_aix; } }\ncfg_if! { if #[cfg(any(target_os = "linux", target_os = "l4re"))] { mod either; pub use either::*; } else if #[cfg(target_os = "aix")] { mod user2; } }\n',
    'src/shared.rs': 'pub struct T;\npub struct U;\n',
    'src/either.rs': 'pub struct T;\n',
    'src/aix.rs': 'pub struct T;\npub struct U;\n',
    'src/user_aix.rs': 'fn f() { crate::T; crate::U; }\n',
    'src/user2.rs': 'fn f() { crate::T; }\n',
  })
  t.assert.deepStrictEqual(edges('src/user_aix.rs'), { 'crate::T': 'src/aix.rs', 'crate::U': 'src/aix.rs' })
  t.assert.deepStrictEqual(edges('src/user2.rs'), { 'crate::T': 'src/aix.rs' })
})

test('buildRustTree keeps a module two glob paths reach under either path\'s cfg', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\nmod shared;\n#[cfg(target_os = "linux")] pub use a::*;\n#[cfg(target_os = "macos")] pub use b::*;\n#[cfg(target_os = "aix")] pub use c::*;\n#[cfg(target_os = "aix")] mod user;\n',
    'src/a.rs': 'pub use crate::shared::*;\n',
    'src/b.rs': 'pub use crate::shared::*;\n',
    'src/c.rs': 'pub struct T;\n',
    'src/shared.rs': 'pub struct T;\n',
    'src/user.rs': 'fn f() { crate::T; }\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::T': 'src/c.rs' })
})

test('buildRustTree walks on from a module a second glob path reaches under another cfg', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod mid;\nmod deep;\n#[cfg(target_os = "linux")] pub use a::*;\n#[cfg(target_os = "aix")] pub use b::*;\n#[cfg(target_os = "aix")] mod user;\n',
    'src/a.rs': 'pub use crate::mid::*;\n',
    'src/b.rs': 'pub use crate::mid::*;\n',
    'src/mid.rs': 'pub use crate::deep::*;\n',
    'src/deep.rs': 'pub struct T;\n',
    'src/user.rs': 'fn f() { crate::T; }\n',
  })
  // Reached through mid under linux first, then under aix.
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::T': 'src/deep.rs' })
})

const MANY_OSES = ['macos', 'ios', 'freebsd', 'netbsd', 'openbsd', 'dragonfly', 'solaris', 'illumos', 'haiku', 'aix', 'hurd', 'redox', 'fuchsia', 'android', 'emscripten', 'nto', 'vxworks']

test('buildRustTree keeps every candidate under an any(…) of more alternatives than it tells apart: none is certain', (t) => {
  const any = `any(${MANY_OSES.map((os) => `target_os = "${os}"`).join(', ')})`
  // 17 platforms one way, every other the other: linux builds a.rs
  const listed = treeOf({
    'src/lib.rs': `mod a;\nmod b;\n#[cfg(${any})]\npub use b::T;\n#[cfg(not(${any}))]\npub use a::T;\nmod user;\n`,
    'src/a.rs': 'pub struct T;\n',
    'src/b.rs': 'pub struct T;\n',
    'src/user.rs': 'fn f(_: crate::T) {}\n',
  })
  t.assert.deepStrictEqual(candidates(listed.edges('src/user.rs')['crate::T']), ['src/a.rs', 'src/b.rs'])
  // a module 17 cfg-gated glob paths reach, beside the named import linux builds
  const globbed = treeOf({
    'src/lib.rs': `mod common;\nmod lin;\n${MANY_OSES.map((os, k) => `mod v${k};\n#[cfg(target_os = "${os}")]\npub use crate::v${k}::*;\n`).join('')}#[cfg(target_os = "linux")]\npub use lin::T;\nmod user;\n`,
    'src/common.rs': 'pub struct T;\n',
    'src/lin.rs': 'pub struct T;\n',
    'src/user.rs': 'fn f(_: crate::T) {}\n',
    ...Object.fromEntries(MANY_OSES.map((_, k) => [`src/v${k}.rs`, 'pub use crate::common::*;\n'])),
  })
  t.assert.deepStrictEqual(candidates(globbed.edges('src/user.rs')['crate::T']), ['src/common.rs', 'src/lin.rs'])
})

test('buildRustTree resolves a file no build compiles -- its own cfgs contradict each other -- to every candidate', (t) => {
  // tokio's atomic_u64_static_once_cell.rs is such a file, under both `not(all(test, loom))` and `all(loom, test)`.
  const gates = 'macro_rules! cfg_has64 { ($($i:item)*) => { $( #[cfg(target_has_atomic = "64")] $i )* } }\nmacro_rules! cfg_not_has64 { ($($i:item)*) => { $( #[cfg(not(target_has_atomic = "64"))] $i )* } }\nmacro_rules! cfg_loom_test { ($($i:item)*) => { $( #[cfg(all(loom, test))] $i )* } }\n'
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod macros;\n#[cfg(not(all(test, loom)))]\nmod atomic;\n',
    'src/macros.rs': gates,
    'src/atomic.rs': 'cfg_has64! { #[path = "native.rs"] mod imp; }\ncfg_not_has64! { #[path = "as_mutex.rs"] mod imp; }\n',
    'src/native.rs': 'pub(crate) use std::sync::atomic::AtomicU64;\n',
    'src/as_mutex.rs': 'cfg_loom_test! { mod once_cell; }\npub(crate) struct AtomicU64;\n',
    'src/once_cell.rs': 'use super::AtomicU64;\n',
  })
  t.assert.deepStrictEqual(candidates(edges('src/once_cell.rs')['super::AtomicU64']), ['src/as_mutex.rs', 'src/native.rs'])
})

test('evalCfg and buildRustTree keep cfg values that differ only in spaces apart', (t) => {
  decides(t, { 'all(my="a b", not(my = "a b"))': false }) // the same leaf, spaced differently
  for (const cfg of ['all(my = "a b", not(my = "ab"))', 'all(my = "a  b", not(my = "a b"))']) {
    decides(t, { [cfg]: null })
    const { edges } = treeOf({ 'src/lib.rs': `#[cfg(${cfg})]\nmod x;\n`, 'src/x.rs': '' })
    t.assert.deepStrictEqual(edges('src/lib.rs'), { 'mod x': 'src/x.rs' }, cfg)
  }
})

test('buildRustTree takes a candidate under a custom cfg only after one under none: `loom` is off in a default build', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod user;\n#[cfg(loom)] pub use a::X;\n#[cfg(not(loom))] pub use b::X;\n#[cfg(any(loom, target_os = "aix"))] pub use a::Y;\n#[cfg(unix)] pub use b::Y;\n',
    'src/a.rs': 'pub struct X;\npub struct Y;\n',
    'src/b.rs': 'pub struct X;\npub struct Y;\n',
    'src/user.rs': 'fn f() { crate::X; crate::Y; }\n',
  })
  // `any(loom, target_os = "aix")` may hold on aix, so a's Y is one of two.
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::X': 'src/b.rs', 'crate::Y': { 'any(loom, target_os = "aix")': 'src/a.rs', unix: 'src/b.rs' } })
})

test('buildRustTree lets a child module under a custom cfg give way to an import of its name, but not for an asker under that cfg', (t) => {
  // serde has this `mod de` in docs.rs builds only.
  const { edges } = treeOf({
    'src/lib.rs': '#[cfg(docsrs)]\npub mod de;\n#[cfg(not(docsrs))]\npub use serde_core::de;\nmod private;\n#[cfg(docsrs)]\nmod docs;\n',
    'src/de.rs': 'pub trait Error {}\n',
    'src/private.rs': 'use crate::de::Error;\n',
    'src/docs.rs': 'use crate::de::Error;\n',
    'vendor/serde_core/src/lib.rs': 'pub mod de { pub trait Error {} }\n',
  })
  t.assert.deepStrictEqual(edges('src/private.rs'), { 'use serde_core': 'vendor/serde_core/src/lib.rs' })
  t.assert.deepStrictEqual(edges('src/docs.rs'), { 'crate::de::Error': 'src/de.rs' })
})

test('buildRustTree lets a local module under a custom cfg give way to a glob or a binding of the module, as a doubtful candidate does', (t) => {
  const target = (lib, other) => treeOf({ 'src/lib.rs': lib, 'src/util.rs': 'pub fn g() {}\n', ...other }).edges('src/lib.rs')['util::g']
  const declaring = { 'src/other.rs': 'pub mod util;\n', 'src/other/util.rs': 'pub fn g() {}\n' }
  const globbing = 'mod other;\n#[cfg(docsrs)]\nmod util;\nuse other::*;\nfn f() { util::g(); }\n'
  t.assert.equal(target(globbing, declaring), 'src/other/util.rs') // a default build has no `mod util`: rustc takes the glob's
  t.assert.equal(target(globbing, { 'src/other.rs': '' }), 'src/util.rs') // nothing else of the name: the module
  // serde's case: the docsrs-only module beside the `pub use` of every other build.
  t.assert.equal(target('mod other;\n#[cfg(docsrs)]\nmod util;\n#[cfg(not(docsrs))]\nuse other::util;\nfn f() { util::g(); }\n', declaring), 'src/other/util.rs')
})

test('buildRustTree lets a local module give way to a glob of its name only when none of its files may be there', (t) => {
  const files = {
    'src/lib.rs': 'mod other;\nuse crate::other::*;\n#[cfg_attr(loom, path = "loom_imp.rs")]\nmod imp;\nfn f() { imp::X::real() }\n',
    'src/other.rs': 'pub mod imp { pub struct X; }\n',
    'src/imp.rs': 'pub struct X;\n',
    'src/loom_imp.rs': 'pub struct X;\n',
  }
  t.assert.equal(treeOf(files).edges('src/lib.rs')['imp::X::real'], 'src/imp.rs') // there in every build, whichever its file: it shadows the glob
  const gated = treeOf({ ...files, 'src/lib.rs': 'mod other;\nuse crate::other::*;\n#[cfg(loom)]\nmod imp;\nfn f() { imp::X::real() }\n' })
  t.assert.equal(gated.edges('src/lib.rs')['imp::X::real'], 'src/other.rs')
})

test('buildRustTree reads a #[cfg] on a macro invocation as gating its body, and a cfg_<x>! body as a gate of its own', (t) => {
  const items = scanRustItems('#[cfg(any(unix, target_os = "hermit"))]\ncfg_os_poll! {\n    mod unix;\n    pub use self::unix::*;\n}\n#[cfg(windows)]\ncfg_os_poll! {\n    mod windows;\n}\ncfg_not_os_poll! {\n    mod shell;\n    pub(crate) use self::shell::*;\n}\n#[cfg(feature = "x")]\nmacro_rules! m { () => { mod inner; } }\n')
  t.assert.deepStrictEqual(rows(items.mods, 'name', 'cfg', 'macro'), [['unix', 'any(unix, target_os = "hermit")', 'cfg_os_poll'], ['windows', 'windows', 'cfg_os_poll'], ['shell', null, 'cfg_not_os_poll'], ['inner', null, 'macro_rules']])
  t.assert.deepStrictEqual(items.imports.map((im) => [im.segments.join('::'), im.cfg, im.macro]), [['self::unix', 'any(unix, target_os = "hermit")', 'cfg_os_poll'], ['self::shell', null, 'cfg_not_os_poll']])
  // mio's case: a unix waker's `crate::sys::Selector` is its own platform's, not the windows one (whose `#[cfg(windows)]`
  // sits on the `cfg_os_poll!` invocation) nor the shell one (under the negation of the waker's gate).
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod macros;\nmod sys;\n',
    'src/macros.rs': 'macro_rules! cfg_os_poll { ($($i:item)*) => { $( #[cfg(feature = "os-poll")] $i )* } }\nmacro_rules! cfg_not_os_poll { ($($i:item)*) => { $( #[cfg(not(feature = "os-poll"))] $i )* } }\n',
    'src/sys/mod.rs': '#[cfg(any(unix, target_os = "hermit"))]\ncfg_os_poll! {\n    mod unix;\n    pub use self::unix::*;\n}\n#[cfg(windows)]\ncfg_os_poll! {\n    mod windows;\n    pub use self::windows::*;\n}\ncfg_not_os_poll! {\n    mod shell;\n    pub(crate) use self::shell::*;\n}\n',
    'src/sys/unix/mod.rs': 'cfg_os_poll! {\n    #[cfg_attr(target_os = "linux", path = "selector/epoll.rs")]\n    #[cfg_attr(target_os = "macos", path = "selector/kqueue.rs")]\n    mod selector;\n    pub(crate) use self::selector::*;\n    #[cfg_attr(target_os = "linux", path = "waker/eventfd.rs")]\n    #[cfg_attr(target_os = "macos", path = "waker/kqueue.rs")]\n    mod waker;\n    pub(crate) use self::waker::Waker;\n}\n',
    'src/sys/unix/selector/epoll.rs': 'pub struct Selector;\n',
    'src/sys/unix/selector/kqueue.rs': 'pub struct Selector;\n',
    'src/sys/unix/waker/eventfd.rs': 'use crate::sys::Selector;\npub struct Waker;\n',
    'src/sys/unix/waker/kqueue.rs': 'use crate::sys::Selector;\npub struct Waker;\n',
    'src/sys/windows/mod.rs': 'mod selector;\npub use selector::Selector;\n',
    'src/sys/windows/selector.rs': 'pub struct Selector;\n',
    'src/sys/shell/mod.rs': 'mod selector;\nmod waker;\npub use self::selector::Selector;\n',
    'src/sys/shell/selector.rs': 'pub struct Selector;\n',
    'src/sys/shell/waker.rs': 'use crate::sys::Selector;\n',
  })
  t.assert.equal(edges('src/sys/unix/waker/eventfd.rs')['crate::sys::Selector'], 'src/sys/unix/selector/epoll.rs')
  t.assert.equal(edges('src/sys/unix/waker/kqueue.rs')['crate::sys::Selector'], 'src/sys/unix/selector/kqueue.rs')
  t.assert.equal(edges('src/sys/shell/waker.rs')['crate::sys::Selector'], 'src/sys/shell/selector.rs')
})

test('scanRustItems reads the cfg a gate macro\'s definition wraps items in; buildRustTree ranks by it', (t) => {
  const macros = [
    'macro_rules! cfg_rt { ($($item:item)*) => { $( #[cfg(feature = "rt")] #[cfg_attr(docsrs, doc(cfg(feature = "rt")))] $item )* } }',
    'macro_rules! cfg_not_rt { ($($item:item)*) => { $( #[cfg(not(feature = "rt"))] $item )* } }',
    'macro_rules! cfg_both { ($($item:item)*) => { $( #[cfg(unix)] #[cfg(feature = "rt")] $item )* } }',
    'macro_rules! cfg_plain { ($($item:item)*) => { $( $item )* } }', // wraps nothing in a cfg: unreadable
    'macro_rules! cfg_not_plain { ($($item:item)*) => { $( $item )* } }',
  ].join('\n')
  t.assert.deepStrictEqual(rows(scanRustItems(macros).macros, 'name', 'gate'), [
    ['cfg_rt', 'feature = "rt"'], ['cfg_not_rt', 'not(feature = "rt")'], ['cfg_both', 'all(feature = "rt", unix)'], ['cfg_plain', null], ['cfg_not_plain', null],
  ])
  const sources = {
    'src/lib.rs': `#[macro_use]\nmod macros;\nmod a;\nmod b;\nmod user;\ncfg_rt! { pub use a::X; }\ncfg_not_rt! { pub use b::X; }\ncfg_plain! { pub use a::Y; }\ncfg_not_plain! { pub use b::Y; }\n`,
    'src/macros.rs': macros,
    'src/a.rs': 'pub struct X;\npub struct Y;\n',
    'src/b.rs': 'pub struct X;\npub struct Y;\n',
    'src/user.rs': 'fn f() { crate::X; crate::Y; }\n',
  }
  const target = (options) => treeOf(sources, options).edges('src/user.rs')['crate::X']
  // No features known: either, each under its gate's cfg.
  t.assert.deepStrictEqual(target(), { 'feature = "rt"': 'src/a.rs', 'not(feature = "rt")': 'src/b.rs' })
  // `rt` off, and on: the one that build compiles, whichever is written first.
  const cargoWith = (features) => ({ packageInfo: () => ({ dir: '.' }), isTestTarget: () => false, isVendored: () => false, featuresFor: () => features, maybeFeaturesFor: () => null, platformOf: () => null, cfgsSetFor: () => null, resolveCrate: () => null, isLibRoot: () => false, unitOfCrate: (_, u) => u })
  t.assert.equal(target({ cargo: cargoWith(new Set()) }), 'src/b.rs')
  t.assert.equal(target({ cargo: cargoWith(new Set(['rt'])) }), 'src/a.rs')
})

test('buildRustTree takes `cfg_x!` and `cfg_not_x!` for each other\'s negation only when their definitions say so', (t) => {
  // A file under `cfg_x!` asks for a name only `cfg_not_x!`'s body provides. `feature = "x"` and `feature = "y"` may
  // hold together.
  const sources = {
    'src/lib.rs': '#[macro_use]\nmod macros;\ncfg_x! { mod user; }\ncfg_not_x! { mod b; pub use b::Z; }\n',
    'src/macros.rs': 'macro_rules! cfg_x { ($($i:item)*) => { $( #[cfg(feature = "x")] $i )* } }\nmacro_rules! cfg_not_x { ($($i:item)*) => { $( #[cfg(feature = "y")] $i )* } }\n',
    'src/b.rs': 'pub struct Z;\n',
    'src/user.rs': 'fn f() { crate::Z; }\n',
  }
  t.assert.equal(treeOf(sources).edges('src/user.rs')['crate::Z'], 'src/b.rs')
  // With the second as the negation they exclude each other: the path stays on the module it reached.
  const negated = treeOf({ ...sources, 'src/macros.rs': 'macro_rules! cfg_x { ($($i:item)*) => { $( #[cfg(feature = "x")] $i )* } }\nmacro_rules! cfg_not_x { ($($i:item)*) => { $( #[cfg(not(feature = "x"))] $i )* } }\n' })
  t.assert.equal(negated.edges('src/user.rs')['crate::Z'], 'src/lib.rs')
})

test('buildRustTree ranks a module\'s own items with its imports, one leading out of the bundle included', (t) => {
  const gate = (name, cfg) => `macro_rules! ${name} {\n    ($($item:item)*) => {\n        $(\n            #[cfg(${cfg})]\n            $item\n        )*\n    }\n}\n`
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod macros;\nmod atomic_u64;\nmod trace;\nmod user;\n',
    'src/macros.rs': gate('cfg_has_atomic_u64', 'target_has_atomic = "64"') + gate('cfg_not_has_atomic_u64', 'not(target_has_atomic = "64")') + gate('cfg_taskdump', 'test') + gate('cfg_not_taskdump', 'not(test)'),
    // tokio's case: std's `AtomicU64` re-exported in one variant file, a mutex-based one defined in the other.
    'src/atomic_u64.rs': 'cfg_has_atomic_u64! {\n    #[path = "native.rs"]\n    mod imp;\n}\ncfg_not_has_atomic_u64! {\n    #[path = "as_mutex.rs"]\n    mod imp;\n}\npub(crate) use imp::AtomicU64;\n',
    'src/native.rs': 'pub(crate) use std::sync::atomic::{AtomicU64, Ordering};\n',
    'src/as_mutex.rs': 'pub(crate) struct AtomicU64;\n',
    // tokio's case: an import under a gate that is off, the fn defined under its negation.
    'src/trace.rs': 'cfg_taskdump! {\n    pub(crate) use crate::user::trace_leaf;\n}\ncfg_not_taskdump! {\n    pub(crate) fn trace_leaf() {}\n}\n',
    'src/user.rs': 'use crate::atomic_u64::AtomicU64;\npub(crate) fn trace_leaf() {}\nfn f() { crate::trace::trace_leaf(); }\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::atomic_u64::AtomicU64': { 'target_has_atomic = "64"': 'src/native.rs', 'not(target_has_atomic = "64")': 'src/as_mutex.rs' },
    'crate::trace::trace_leaf': 'src/trace.rs',
    'crate::atomic_u64': 'src/atomic_u64.rs',
  })
})

// --- tree: crates ---

test('buildRustTree resolves crate references to in-tree roots and reports the rest in unresolvedCrates', async (t) => {
  const vendored = await treeOfProject('vendored-transitive', 'src/main.rs', { roots: ['src/main.rs'], baseDir: fixturePath('rust-bundle/vendored-transitive') })
  t.assert.deepStrictEqual(vendored.edges('src/main.rs'), {
    'use alpha': 'vendor/alpha/src/lib.rs',
    'use gamma': 'vendor/gamma/src/lib.rs', // `use gamma;`
    'use delta': 'vendor/delta/src/lib.rs', // `use delta::{self, D};`
  })
  const alpha = vendored.edges('vendor/alpha/src/lib.rs')
  t.assert.equal(alpha['use beta_lib'], 'vendor/beta-lib/src/lib.rs') // vendored -> vendored
  t.assert.equal(alpha['crate::inner::x'], 'vendor/alpha/src/inner.rs') // a vendored crate's own tree
  t.assert.deepStrictEqual(vendored.unresolvedCrates, ['missing_crate'])

  const none = await treeOfProject('no-vendor', 'src/main.rs', { roots: ['src/main.rs'], baseDir: fixturePath('rust-bundle/no-vendor') })
  t.assert.deepStrictEqual(none.unresolvedCrates, ['serde', 'syn']) // not std, not the local module `a`
})

test('buildRustTree without baseDir still resolves vendored crates among the loaded sources', async (t) => {
  const { edges } = await treeOfProject('with-vendored-crate', 'src/main.rs')
  t.assert.equal(edges('src/main.rs')['use cool_lib'], 'vendor/cool-lib/src/lib.rs')
})

test('buildRustTree does not take a name a file imported for a crate', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/main.rs': 'use std::io;\nuse io::Result;\nextern crate alpha as a;\nfn main() -> Result<()> { a::run(); io::stdin(); Ok(()) }\n',
    'vendor/io/src/lib.rs': '', 'vendor/a/src/lib.rs': '', 'vendor/alpha/src/lib.rs': '',
  }, { roots: ['src/main.rs'] })
  t.assert.deepStrictEqual(edges('src/main.rs'), { 'use alpha': 'vendor/alpha/src/lib.rs' })
  t.assert.deepStrictEqual(unresolvedCrates, [])
})

test('buildRustTree does not report a lead a glob into another crate may provide', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\n',
    'src/a.rs': 'use syn::*;\nuse punctuated::Punctuated;\nuse missing_crate::X;\nmod inner { use super::*; use token::Comma; }\n',
    'src/b.rs': 'use std::io::prelude::*;\nuse Kind::*;\nuse other_missing::Y;\nenum Kind { A }\n',
    'src/c.rs': 'use proc_macro2::*;\nuse unseen::Z;\n',
    'vendor/syn/src/lib.rs': 'pub mod punctuated;\npub mod token;\n',
    'vendor/syn/src/punctuated.rs': '',
    'vendor/syn/src/token.rs': '',
  })
  // syn is in-tree, so what its glob brings in is known: `punctuated` and `token`, not `missing_crate`. A glob into a
  // crate that isn't (proc_macro2) may bring anything in, `unseen` included; a sysroot glob or an enum's brings in no
  // crate-like lead.
  t.assert.deepStrictEqual(unresolvedCrates, ['missing_crate', 'other_missing', 'proc_macro2'])
  t.assert.deepStrictEqual(edges('src/a.rs'), { 'use syn': 'vendor/syn/src/lib.rs' })
})

test('buildRustTree lets a glob into an in-tree crate explain the names of the module it names there', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'use tokio::sync::*;\nuse mpsc::channel;\nuse nothere::x;\nmod deep;\n',
    'src/deep.rs': 'use tokio::*;\nuse oneshot::Sender;\n', // through tokio's root's own glob
    'vendor/tokio/src/lib.rs': 'pub mod sync;\npub use sync::*;\n',
    'vendor/tokio/src/sync/mod.rs': 'pub mod mpsc;\npub use inner::*;\nmod inner;\n',
    'vendor/tokio/src/sync/mpsc.rs': 'pub fn channel() {}\n',
    'vendor/tokio/src/sync/inner.rs': 'pub mod oneshot;\n',
    'vendor/tokio/src/sync/inner/oneshot.rs': 'pub struct Sender;\n',
  })
  t.assert.deepStrictEqual(edges('src/lib.rs'), { 'use tokio': 'vendor/tokio/src/lib.rs', 'mod deep': 'src/deep.rs' })
  t.assert.deepStrictEqual(edges('src/deep.rs'), { 'use tokio': 'vendor/tokio/src/lib.rs' })
  t.assert.deepStrictEqual(unresolvedCrates, ['nothere'])
})

test('buildRustTree follows the crate root\'s `extern crate … as` alias from any module', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'extern crate serde_core as s;\nextern crate missing_dep as md;\nmod a;\n',
    'src/a.rs': 'use s::Value;\nfn f() { s::to_value(); md::x(); }\nuse md::Y;\n',
    'vendor/serde_core/src/lib.rs': '',
  })
  t.assert.deepStrictEqual(edges('src/a.rs'), { 'use serde_core': 'vendor/serde_core/src/lib.rs' })
  t.assert.deepStrictEqual(unresolvedCrates, ['missing_dep']) // by its crate name, not the alias
})

test('buildRustTree follows `extern crate … as` like a use, and `extern crate self` to the crate root', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'pub extern crate serde_json as json;\nextern crate self as me;\nmod util;\nmod user;\n',
    'src/util.rs': 'pub fn f() {}\n',
    'src/user.rs': 'extern crate serde_core as s;\nfn f() { s::Value::Null; crate::json::Value::Null; me::util::f(); }\n',
    'vendor/serde_json/src/lib.rs': '',
    'vendor/serde_core/src/lib.rs': '',
  })
  t.assert.deepStrictEqual(unresolvedCrates, [])
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'use serde_core': 'vendor/serde_core/src/lib.rs', // `s::Value`, through the alias
    'use serde_json': 'vendor/serde_json/src/lib.rs', // `crate::json::Value`, through the root's `pub extern crate … as json`
    'me::util::f': 'src/util.rs', // `crate::util::f`: the root's `extern crate self as me` is in the extern prelude
  })
  t.assert.deepStrictEqual(edges('src/lib.rs'), { 'use serde_json': 'vendor/serde_json/src/lib.rs', 'mod util': 'src/util.rs', 'mod user': 'src/user.rs' })
})

test('buildRustTree reads `extern crate self as x;` as the crate root from every module: no crate `x` to report', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'extern crate self as gm1;\nmod b;\npub struct X;\n',
    'src/b.rs': 'use gm1::X;\nmod inner { use gm1::X; }\n',
  })
  t.assert.deepStrictEqual(unresolvedCrates, [])
  t.assert.deepStrictEqual(edges('src/b.rs'), { 'gm1::X': 'src/lib.rs' })
})

test('buildRustTree survives a `use log;` or `use x::{self}` in a module spread over platform files', (t) => {
  // A one-segment import there asks its own module for the name, which is that very import: no recursion.
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': '#[cfg_attr(unix, path = "u.rs")]\n#[cfg_attr(windows, path = "w.rs")]\nmod sys;\nmod x;\n',
    'src/u.rs': 'use log;\nuse crate::x::{self, Y};\nfn f() { log::info!("x"); x::g(); }\n',
    'src/w.rs': 'use crate::x::Y;\n',
    'src/x.rs': 'pub struct Y;\npub fn g() {}\n',
  })
  t.assert.deepStrictEqual(edges('src/u.rs'), { 'crate::x': 'src/x.rs', 'crate::x::Y': 'src/x.rs', 'x::g': 'src/x.rs' })
  t.assert.deepStrictEqual(unresolvedCrates, ['log'])
})

test('buildRustTree follows the same `use log;` in two platform files of one module without looping', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod sys;\n',
    'src/sys.rs': '#[cfg(unix)] #[path = "sys/u.rs"] mod imp;\n#[cfg(windows)] #[path = "sys/w.rs"] mod imp;\npub use self::imp::*;\n',
    'src/sys/u.rs': 'use log;\npub fn u() { log::info!("u"); }\n',
    'src/sys/w.rs': 'use log;\npub fn w() { log::info!("w"); }\n',
    'vendor/log/src/lib.rs': '',
  })
  t.assert.deepStrictEqual(edges('src/sys/u.rs'), { 'use log': 'vendor/log/src/lib.rs' })
  t.assert.deepStrictEqual(edges('src/sys/w.rs'), { 'use log': 'vendor/log/src/lib.rs' })
  // The same through cfg_if! branches both importing the crate.
  const branches = treeOf({
    'src/lib.rs': 'cfg_if! { if #[cfg(unix)] { use libc; mod u; } else { use libc; mod w; } }\n',
    'src/u.rs': 'fn f() { libc::getpid(); }\n',
    'src/w.rs': '',
    'vendor/libc/src/lib.rs': '',
  })
  t.assert.deepStrictEqual(branches.edges('src/u.rs'), { 'use libc': 'vendor/libc/src/lib.rs' })
})

test('buildRustTree never lets a value item lead a path: `fn log` and `*const libc::c_char` beside the crates', (t) => {
  const { defined } = scanRustItems('extern "C" { pub fn f(p: *const libc::c_char) -> *mut libc::c_void; }\nfn g(p: *const libc::c_char) {}\nfn log() {}\nstatic S: u8 = 0;\nconst C: u8 = 0;\nstruct T;\nuse log::info;\n')
  t.assert.deepStrictEqual(rows(defined, 'name', 'ns'), [['f', 'value'], ['g', 'value'], ['log', 'value'], ['S', 'value'], ['C', 'value'], ['T', 'type']])
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod net;\n',
    'src/net.rs': 'use libc;\nfn g(p: *const libc::c_char) {}\nfn log() {}\nuse log::info;\n',
    'vendor/libc/src/lib.rs': '',
    'vendor/log/src/lib.rs': '',
  })
  t.assert.deepStrictEqual(edges('src/net.rs'), { 'use libc': 'vendor/libc/src/lib.rs', 'use log': 'vendor/log/src/lib.rs' })
  t.assert.deepStrictEqual(unresolvedCrates, [])
  // A one-segment path may still name the fn (`log()` is `crate::log`).
  const own = treeOf({ 'src/lib.rs': 'mod net;\nmod user;\n', 'src/net.rs': 'pub fn log() {}\n', 'src/user.rs': 'fn f() { crate::net::log(); }\n' })
  t.assert.deepStrictEqual(own.edges('src/user.rs'), { 'crate::net::log': 'src/net.rs' })
})

test('buildRustTree lets a name imported as a value still lead a path to the crate of that name', (t) => {
  const files = {
    'src/lib.rs': 'mod util;\nmod user;\n',
    'src/util.rs': 'pub fn log() {}\npub static TABLE: u8 = 0;\npub mod real { pub struct Formatter; }\n',
    'src/user.rs': 'use crate::util::log;\nuse crate::util::TABLE;\nuse crate::util::real as fmt;\nfn f() { log::info!("x"); log(); fmt::Formatter; }\n',
    'vendor/log/src/lib.rs': '',
  }
  const { tree, edges, unresolvedCrates } = treeOf(files)
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::util::log': 'src/util.rs', 'crate::util::TABLE': 'src/util.rs', 'crate::util::real': 'src/util.rs', 'use log': 'vendor/log/src/lib.rs', 'fmt::Formatter': 'src/util.rs' })
  t.assert.deepStrictEqual([unresolvedCrates, tree.wantedRoots], [[], []])
  delete files['vendor/log/src/lib.rs']
  t.assert.equal(treeOf(files, { baseDir: fixturePath('rust-bundle/use-crate') }).edges('src/user.rs')['use log'], undefined)
})

// --- tree: macros ---

test('buildRustTree gives a bare macro call an edge only to a macro in its textual scope', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod macros;\nmod other;\nmod user;\n',
    'src/macros.rs': 'macro_rules! ready { () => {} }\n',
    'src/other.rs': 'macro_rules! vec { () => {} }\n#[macro_export]\nmacro_rules! exported { () => {} }\n',
    'src/user.rs': 'fn f() { ready!(); vec![1]; exported!(); }\n',
  })
  // `vec!` is std's: other.rs's private one is not in scope here. Nor is its exported one by bare name, as for rustc,
  // though `crate::exported!` and the root file see it.
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'ready!': 'src/macros.rs' })
})

test('buildRustTree gives a bare macro call its textual scope: definitions before the mounting mod, a #[macro_use] mod\'s within its module', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod early;\nmacro_rules! late { () => {} }\nmod a;\nmod b;\nmod later;\n',
    'src/early.rs': 'fn f() { late!(); }\n',
    'src/later.rs': 'fn f() { late!(); }\n',
    'src/a.rs': '#[macro_use]\nmod inner_macros;\nmod uses;\nfn f() { nested!(); }\n',
    'src/a/inner_macros.rs': 'macro_rules! nested { () => {} }\n',
    'src/a/uses.rs': 'fn f() { nested!(); }\n',
    'src/b.rs': 'fn f() { nested!(); }\n',
  })
  t.assert.deepStrictEqual(edges('src/early.rs'), {}) // `late!` is defined after `mod early;`
  t.assert.deepStrictEqual(edges('src/later.rs'), { 'late!': 'src/lib.rs' })
  t.assert.deepStrictEqual(edges('src/a.rs'), { 'mod inner_macros': 'src/a/inner_macros.rs', 'mod uses': 'src/a/uses.rs', 'nested!': 'src/a/inner_macros.rs' })
  t.assert.deepStrictEqual(edges('src/a/uses.rs'), { 'nested!': 'src/a/inner_macros.rs' }) // mounted after the `#[macro_use] mod`
  t.assert.deepStrictEqual(edges('src/b.rs'), {}) // a's `#[macro_use]` reaches a, not the crate
})

test('buildRustTree shadows macros in source order: a #[macro_use] mod and the file\'s own definitions alike', (t) => {
  const files = {
    'src/lib.rs': 'macro_rules! tri { () => {} }\n#[macro_use]\nmod macros;\nmod user;\n',
    'src/macros.rs': 'macro_rules! tri { () => {} }\n',
    'src/user.rs': 'fn f() { tri!(); }\n',
  }
  t.assert.deepStrictEqual(treeOf(files).edges('src/user.rs'), { 'tri!': 'src/macros.rs' })
  const swapped = treeOf({ ...files, 'src/lib.rs': '#[macro_use]\nmod macros;\nmacro_rules! tri { () => {} }\nmod user;\n' })
  t.assert.deepStrictEqual(swapped.edges('src/user.rs'), { 'tri!': 'src/lib.rs' })
})

test('buildRustTree decides a bare macro call\'s scope at the call: a later definition in the file does not shadow it', (t) => {
  const user = 'fn f() { x!(); }\nmacro_rules! x { () => {} }\nfn g() { x!(); }\n'
  t.assert.deepStrictEqual([...scanRustItems(user).calls], [['x', [9, 54]]])
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod m;\nmod user;\n',
    'src/m.rs': 'macro_rules! x { () => {} }\n',
    'src/user.rs': user,
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'x!': 'src/m.rs' })
})

test('buildRustTree looks a macro call up among macros: a fn or module of the name is no `m!`', (t) => {
  const files = {
    'src/lib.rs': 'mod macros;\nmod user;\nmod m {}\n',
    'src/macros.rs': 'macro_rules! m { () => {} }\npub(crate) use m;\n',
    'src/user.rs': 'use crate::macros::*;\nfn m() {}\nfn f() { m!(); }\n',
  }
  for (const changed of [
    {}, // beside a fn of the file's own
    { 'src/lib.rs': 'mod macros;\nmod user;\nmod m {}\npub(crate) use macros::*;\n', 'src/user.rs': 'use crate::*;\nfn f() { m!(); }\n' }, // the root's module
    { 'src/user.rs': 'use crate::macros::*;\nmod m;\nfn f() { m!(); }\n', 'src/user/m.rs': '' }, // its own module
  ]) t.assert.equal(treeOf({ ...files, ...changed }).edges('src/user.rs')['m!'], 'src/macros.rs')
})

test('buildRustTree resolves a fn call at the root through a glob before an exported macro of that name, and `use log` as the crate', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod facade;\nmod macros;\nmod user;\npub use facade::*;\nuse log::info;\n',
    'src/facade.rs': 'pub fn helper() {}\n',
    'src/macros.rs': '#[macro_export]\nmacro_rules! helper { () => {} }\nmacro_rules! log { () => {} }\n',
    'src/user.rs': 'fn f() { crate::helper(); $crate::helper!(); }\nuse log;\nuse log::debug;\n',
    'vendor/log/src/lib.rs': '',
  })
  t.assert.deepStrictEqual(unresolvedCrates, [])
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::helper': 'src/facade.rs', // the fn call: the glob's re-export
    'crate::helper!': 'src/macros.rs', // the invocation: the macro, under a spec of its own
    'use log': 'vendor/log/src/lib.rs', // a private `macro_rules! log` in macros.rs is not what `use log` names
  })
  t.assert.equal(edges('src/lib.rs')['use log'], 'vendor/log/src/lib.rs')
})

test('buildRustTree names a macro by path only as the final segment of an invocation or at the crate root', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod macros;\nmod span;\nmod facade;\nmod user;\npub use facade::*;\nuse log::debug;',
    'src/macros.rs': '#[macro_export]\nmacro_rules! span { () => {} }\n#[macro_export]\nmacro_rules! helper { () => {} }\n#[macro_export]\nmacro_rules! log { () => {} }\n',
    'src/span.rs': 'pub struct Span;\n',
    'src/facade.rs': 'pub fn helper() {}\n',
    'src/user.rs': 'fn f() { $crate::span!(); crate::span::Span::new(); $crate::helper!(); crate::helper(); }\nuse log::info;\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), {
    'crate::span!': 'src/macros.rs', // `$crate::span!()`: the macro, not the module of that name
    'crate::span::Span::new': 'src/span.rs',
    'crate::helper!': 'src/macros.rs', // the invocation: the exported macro
    'crate::helper': 'src/facade.rs', // the path: the glob's re-export
  })
  t.assert.deepStrictEqual(unresolvedCrates, ['log']) // `use log::debug` names the crate, not the crate's own `log!` macro
})

test('buildRustTree follows a `use` of a macro_rules! macro defined in the crate, not a crate of that name', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'macro_rules! cfg_if { () => {} }\npub(crate) use cfg_if;\nmod util;\nmod user;\n',
    'src/util.rs': 'macro_rules! helper { () => {} }\npub(crate) use helper;\nfn f() { helper!(); }\n',
    'src/user.rs': 'use crate::cfg_if;\nuse crate::util::helper;\nfn f() { cfg_if! {} helper!(); }\n',
    'vendor/cfg-if/src/lib.rs': '',
  })
  t.assert.deepStrictEqual(unresolvedCrates, [])
  t.assert.deepStrictEqual(edges('src/lib.rs'), { 'mod util': 'src/util.rs', 'mod user': 'src/user.rs' }) // `use cfg_if` is the macro above, not vendor/cfg-if
  t.assert.deepStrictEqual(edges('src/util.rs'), {})
  // `cfg_if!` is also in textual scope; `helper!`, of a sibling file, is reached through the `use`.
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::cfg_if': 'src/lib.rs', 'crate::util::helper': 'src/util.rs', 'cfg_if!': 'src/lib.rs', 'helper!': 'src/util.rs' })
})

test('buildRustTree takes a one-segment root path for an exported macro when no crate has the name', (t) => {
  // anyhow re-exports its own macro as `format_err` so.
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod macros;\npub use anyhow as format_err;\n',
    'src/macros.rs': '#[macro_export]\nmacro_rules! anyhow { () => {} }\n',
  })
  t.assert.deepStrictEqual(unresolvedCrates, [])
  t.assert.deepStrictEqual(edges('src/lib.rs'), { 'mod macros': 'src/macros.rs', anyhow: 'src/macros.rs' })
})

test('buildRustTree takes a one-segment path for an exported macro only at the crate root', (t) => {
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': 'mod macros;\nmod child;\npub use anyhow as format_err;\n',
    'src/macros.rs': '#[macro_export]\nmacro_rules! anyhow { () => {} }\n',
    'src/child.rs': 'use anyhow;\nuse crate::anyhow as also;\n',
  })
  t.assert.deepStrictEqual(edges('src/lib.rs'), { 'mod macros': 'src/macros.rs', 'mod child': 'src/child.rs', anyhow: 'src/macros.rs' })
  t.assert.deepStrictEqual(edges('src/child.rs'), { 'crate::anyhow': 'src/macros.rs' }) // `use anyhow;` in a child names the crate
  t.assert.deepStrictEqual(unresolvedCrates, ['anyhow'])
})

test('buildRustTree gives a macro of another crate an edge, through an import, an alias, a path and #[macro_use] extern crate', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nmod c;\nmod prelude;\nuse prelude::*;\nfn f() { pm!(); }\n',
    'src/a.rs': 'use dep::mac;\nfn f() { mac!(); }\n',
    'src/b.rs': 'use dep::other as o;\nfn f() { o!(); }\n',
    'src/c.rs': 'fn f() { dep::other!(); }\n',
    'src/prelude.rs': 'pub use dep::mac as pm;\n',
    'tool/main.rs': '#[macro_use]\nextern crate dep;\nfn main() { other!(); }\n',
    'vendor/dep/src/lib.rs': '#[macro_use]\nmod macros;\n#[macro_export]\nmacro_rules! mac { () => {} }\n',
    'vendor/dep/src/macros.rs': '#[macro_export]\nmacro_rules! other { () => {} }\n',
  }, { roots: ['src/lib.rs', 'tool/main.rs'] })
  t.assert.equal(edges('src/a.rs')['mac!'], 'vendor/dep/src/lib.rs')
  t.assert.equal(edges('src/b.rs')['o!'], 'vendor/dep/src/macros.rs') // the macro the alias names, in the file defining it
  t.assert.equal(edges('src/c.rs')['dep::other!'], 'vendor/dep/src/macros.rs')
  t.assert.equal(edges('src/lib.rs')['pm!'], 'vendor/dep/src/lib.rs') // through the prelude glob
  t.assert.equal(edges('tool/main.rs')['other!'], 'vendor/dep/src/macros.rs')
})

test('buildRustTree finds another crate\'s macro as that crate\'s root does: under its files\' cfgs, through its re-exports', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': 'mod a;\nmod b;\nuse dep::m;\nm!();\nfn f() { dep::m!(); }\n',
    'src/a.rs': 'use dep::{dep, mk};\nmk!();\ndep!();\n',
    'src/b.rs': 'fn f() { dep::plat!(); }\n',
    // serde's case: a docsrs-only copy of the macros beside the re-export of every other build
    'vendor/dep/src/lib.rs': '#[cfg(docsrs)]\n#[macro_use]\n#[path = "alt.rs"]\nmod alt;\n#[cfg(not(docsrs))]\npub use inner::m;\n#[macro_use]\nmod mac;\n#[cfg(unix)]\n#[macro_use]\nmod unix;\n#[cfg(windows)]\n#[macro_use]\nmod windows;\n',
    'vendor/dep/src/alt.rs': '#[macro_export]\nmacro_rules! m { () => {} }\n',
    'vendor/dep/src/mac.rs': '#[macro_export]\nmacro_rules! mk { () => {} }\n#[macro_export]\nmacro_rules! dep { () => {} }\n',
    'vendor/dep/src/unix.rs': '#[macro_export]\nmacro_rules! plat { () => {} }\n',
    'vendor/dep/src/windows.rs': '#[macro_export]\nmacro_rules! plat { () => {} }\n',
    'vendor/inner/src/lib.rs': '#[macro_use]\nmod macros;\n',
    'vendor/inner/src/macros.rs': '#[macro_export]\nmacro_rules! m { () => {} }\n',
  })
  t.assert.equal(edges('src/lib.rs')['m!'], 'vendor/inner/src/macros.rs')
  t.assert.equal(edges('src/lib.rs')['dep::m!'], 'vendor/inner/src/macros.rs')
  // `use dep::{dep, mk}`: the lead of `dep::mk` is the crate, not the macro `dep` beside it
  t.assert.equal(edges('src/a.rs')['mk!'], 'vendor/dep/src/mac.rs')
  t.assert.equal(edges('src/a.rs')['dep!'], 'vendor/dep/src/mac.rs')
  // one definition per platform, neither certain: both
  t.assert.deepStrictEqual(edges('src/b.rs')['dep::plat!'], { unix: 'vendor/dep/src/unix.rs', windows: 'vendor/dep/src/windows.rs' })
  // the root's `pub use util::helper;` of a fn is no `helper!`: the exported macro is
  const own = treeOf({
    'src/lib.rs': 'mod util;\n#[macro_use]\nmod macros;\nmod user;\npub use util::helper;\n',
    'src/util.rs': 'pub fn helper() {}\n',
    'src/macros.rs': '#[macro_export]\nmacro_rules! helper { () => {} }\n',
    'src/user.rs': 'fn f() { crate::helper(); crate::helper!(); }\n',
  })
  t.assert.deepStrictEqual(own.edges('src/user.rs'), { 'crate::helper': 'src/util.rs', 'crate::helper!': 'src/macros.rs' })
})

test('buildRustTree reads a quote!-family body as macro input throughout a package that defines the macro itself', (t) => {
  const user = 'fn f() { quote! { crate::a::b() } }\n'
  t.assert.deepStrictEqual([...scanRustItems(user).skipped], ['quote'])
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod m;\nmod a;\nmod user;\n',
    'src/m.rs': 'macro_rules! quote { ($($t:tt)*) => {} }\n',
    'src/a.rs': 'pub fn b() {}\n',
    'src/user.rs': user,
    'vendor/other/src/lib.rs': 'fn g() { quote! { crate::a::b() } }\n', // another package: a template, skipped
  }, { roots: ['src/lib.rs', 'vendor/other/src/lib.rs'] })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'crate::a::b': 'src/a.rs', 'quote!': 'src/m.rs' })
  t.assert.deepStrictEqual(edges('vendor/other/src/lib.rs'), {})
})

// --- tree: what a macro_rules! template declares, calls and includes ---

test('buildRustTree puts what a macro_rules! template declares where the macro is invoked', (t) => {
  // serde's `crate_root!` is such a macro.
  const lib = '#[macro_use]\nmod m;\nmod before;\nmacro_rules! root { () => { macro_rules! tri { () => {} } mod de; } }\nroot!();\nmod later;\n'
  const { mods, macros } = scanRustItems(lib)
  const call = lib.indexOf('root!()')
  t.assert.deepStrictEqual(mods.filter((m) => m.name === 'de').map((m) => [m.template, m.offset === call]), [['root', true]])
  t.assert.deepStrictEqual(macros.map((m) => [m.name, m.template, m.offset === call]), [['root', null, false], ['tri', 'root', true]])
  const { edges } = treeOf({
    'src/lib.rs': lib,
    'src/m.rs': 'macro_rules! tri { () => {} }\n',
    'src/before.rs': 'fn f() { tri!(); }\n',
    'src/de.rs': 'fn f() { tri!(); }\n',
    'src/later.rs': 'fn f() { tri!(); }\n',
  })
  t.assert.deepStrictEqual(edges('src/before.rs'), { 'tri!': 'src/m.rs' }) // mounted before the invocation
  t.assert.deepStrictEqual(edges('src/de.rs'), { 'tri!': 'src/lib.rs' }) // `tri` stands before `mod de` in the template
  t.assert.deepStrictEqual(edges('src/later.rs'), { 'tri!': 'src/lib.rs' })
})

test('buildRustTree puts a mod a template declares at the invocation in another file, for textual macro scope', (t) => {
  // serde's case: invoked after `#[macro_use] mod macros;`, so de sees `forward_to_deserialize_any!`, and is lib.rs's
  // module, found beside it, not beside crate_root.rs.
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\n#[path = "core/crate_root.rs"]\nmod crate_root;\n#[macro_use]\n#[path = "core/macros.rs"]\nmod macros;\ncrate_root!();\n',
    'src/core/crate_root.rs': 'macro_rules! crate_root { () => { pub mod de; } }\n',
    'src/core/macros.rs': 'macro_rules! forward_to_deserialize_any { () => {} }\n',
    'src/de.rs': 'fn f() { forward_to_deserialize_any!(); }\n',
    'src/core/de.rs': '',
  })
  t.assert.equal(edges('src/lib.rs')['mod de'], 'src/de.rs')
  t.assert.equal(edges('src/core/crate_root.rs')['mod de'], undefined)
  t.assert.deepStrictEqual(edges('src/de.rs'), { 'forward_to_deserialize_any!': 'src/core/macros.rs' })
})

test('buildRustTree resolves a template\'s bare calls where the macro is invoked, and a recursive arm is no invocation', (t) => {
  // `outer!(a)` in user.rs expands `outer!(b)`, then `inner!()`: m2's `inner` is in scope at that call, not in m1.rs,
  // where the template is written.
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod m1;\n#[macro_use]\nmod m2;\nmod user;\n',
    'src/m1.rs': 'macro_rules! outer { (a) => { outer!(b); }; (b) => { inner!(); }; }\n',
    'src/m2.rs': 'macro_rules! inner { () => {}; }\n',
    'src/user.rs': 'fn f() { outer!(a); }\n',
  })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'outer!': 'src/m1.rs', 'inner!': 'src/m2.rs' })
  t.assert.deepStrictEqual(edges('src/m1.rs'), {})
  // What a template emits stands at the file's real invocation, not at a recursive arm's call inside the definition.
  const recursive = treeOf({
    'src/lib.rs': 'macro_rules! make { () => { make!(@go); }; (@go) => { macro_rules! made { () => {} } }; }\nmod early;\nmake!();\nmod late;\n',
    'src/early.rs': 'fn f() { made!(); }\n',
    'src/late.rs': 'fn f() { made!(); }\n',
  })
  t.assert.deepStrictEqual(['early', 'late'].map((name) => recursive.edges(`src/${name}.rs`)['made!']), [undefined, 'src/lib.rs'])
})

test('buildRustTree resolves a template\'s mod beside the files invoking the macro, else beside its definition', (t) => {
  // `mod gm1` is a's, which invokes `decl!`, and what `use a::*;` brings the root. `lone!` is invoked by path only.
  const { edges, unresolvedCrates } = treeOf({
    'src/lib.rs': '#[macro_export]\nmacro_rules! lone { () => { mod solo; } }\nmacro_rules! decl { () => { pub mod gm1; } }\nmod a;\nuse a::*;\nuse gm1::X;\ncrate::lone!();\n',
    'src/a.rs': 'decl!();\n',
    'src/a/gm1.rs': 'pub struct X;\n',
    'src/gm1.rs': '',
    'src/solo.rs': '',
  })
  t.assert.deepStrictEqual(unresolvedCrates, [])
  t.assert.deepStrictEqual(edges('src/a.rs'), { 'decl!': 'src/lib.rs', 'mod gm1': 'src/a/gm1.rs' })
  t.assert.equal(edges('src/lib.rs')['gm1::X'], 'src/a/gm1.rs')
  t.assert.equal(edges('src/lib.rs')['mod gm1'], undefined)
  t.assert.equal(edges('src/lib.rs')['mod solo'], 'src/solo.rs')
})

test('buildRustTree places an exported template\'s mod at its invocation in another crate, as rustc expands it', (t) => {
  // Only the app invokes `a`'s `decl!`: `mod x;` is the app's src/x.rs, where the app's own helper is in scope, not the
  // file beside the definition, which nothing compiles.
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nextern crate a;\nmacro_rules! helper { () => {} }\ndecl!();\n',
    'src/x.rs': 'fn f() { helper!(); }\n',
    'vendor/a/src/lib.rs': 'macro_rules! helper { () => {} }\n#[macro_export]\nmacro_rules! decl { () => { mod x; } }\n',
    'vendor/a/src/x.rs': 'fn f() { helper!(); }\n',
  })
  t.assert.equal(edges('src/lib.rs')['mod x'], 'src/x.rs')
  t.assert.equal(edges('src/x.rs')['helper!'], 'src/lib.rs')
  t.assert.equal(edges('vendor/a/src/lib.rs')['mod x'], undefined)
})

test('buildRustTree declares a template\'s mod and include where the macro is invoked by path, and in the inline module invoking it', (t) => {
  const decl = '#[macro_export]\nmacro_rules! decl { () => { pub mod inner; } }\n'
  const byPath = treeOf({ 'src/lib.rs': `${decl}pub mod sub;\n`, 'src/sub.rs': 'crate::decl!();\n', 'src/sub/inner.rs': '', 'src/inner.rs': '' })
  t.assert.equal(byPath.edges('src/sub.rs')['mod inner'], 'src/sub/inner.rs')
  t.assert.equal(byPath.edges('src/lib.rs')['mod inner'], undefined)
  // Through `$crate::decl!()` in another template, invoked bare.
  const nested = treeOf({ 'src/lib.rs': `${decl}macro_rules! outer { () => { $crate::decl!(); } }\npub mod sub;\n`, 'src/sub.rs': 'outer!();\n', 'src/sub/inner.rs': '', 'src/inner.rs': '' })
  t.assert.equal(nested.edges('src/sub.rs')['mod inner'], 'src/sub/inner.rs')
  const embed = treeOf({
    'src/lib.rs': '#[macro_export]\nmacro_rules! embed { () => { include_str!("data.txt") } }\npub mod sub;\n',
    'src/sub/mod.rs': 'pub fn f() -> &\'static str { crate::embed!() }\n',
    'src/sub/data.txt': '',
  })
  t.assert.equal(embed.edges('src/sub/mod.rs')['include_str data.txt'], 'src/sub/data.txt')
  // Invoked inside an inline module: that module's. Defined in one: the invoker's.
  const inline = treeOf({ 'src/lib.rs': 'macro_rules! decl { () => { pub mod inner; } }\npub mod outer { decl!(); }\n', 'src/outer/inner.rs': '', 'src/inner.rs': '' })
  t.assert.deepStrictEqual(inline.edges('src/lib.rs'), { 'mod outer::inner': 'src/outer/inner.rs' })
  const definedInline = treeOf({ 'src/lib.rs': '#[macro_use]\nmod defs { macro_rules! decl { () => { pub mod inner; } } }\ndecl!();\n', 'src/inner.rs': '', 'src/defs/inner.rs': '' })
  t.assert.deepStrictEqual(definedInline.edges('src/lib.rs'), { 'mod inner': 'src/inner.rs' })
})

test('buildRustTree keeps a template\'s calls and includes with the template when it defines a macro_rules! of its own', (t) => {
  const lib = 'macro_rules! helper { () => {} }\nmacro_rules! outer { () => { macro_rules! inner { () => {} } fn f() -> &\'static str { helper!(); include_str!("data.txt") } } }\nmod user;\n'
  t.assert.deepStrictEqual(scanRustItems(lib).macros.map((m) => [m.name, m.includes.map((i) => i.path), [...m.calls]]), [['helper', [], []], ['outer', ['data.txt'], ['helper', 'include_str']], ['inner', [], []]])
  const { edges } = treeOf({ 'src/lib.rs': lib, 'src/user.rs': 'outer!();\n', 'src/data.txt': 'x' })
  t.assert.deepStrictEqual(edges('src/user.rs'), { 'outer!': 'src/lib.rs', 'include_str data.txt': 'src/data.txt', 'helper!': 'src/lib.rs' })
})

test('buildRustTree declares and calls what a nested macro_rules! body holds where that inner macro is invoked', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod helpers;\nmacro_rules! outer { () => { macro_rules! inner { () => { pub mod x; embed!(); } } } }\nouter!();\npub mod sub;\n',
    'src/helpers.rs': 'macro_rules! embed { () => { pub static S: &str = include_str!("data.txt"); } }\n',
    'src/sub/mod.rs': 'inner!();\n',
    'src/sub/x.rs': '',
    'src/sub/data.txt': '',
    'src/x.rs': '', // decoys rustc never reads
    'src/data.txt': '',
  })
  t.assert.deepStrictEqual(edges('src/sub/mod.rs'), { 'mod x': 'src/sub/x.rs', 'include_str data.txt': 'src/sub/data.txt', 'inner!': 'src/lib.rs', 'embed!': 'src/helpers.rs' })
  t.assert.equal(edges('src/lib.rs')['mod x'], undefined)
  t.assert.equal(edges('src/lib.rs')['include_str data.txt'], undefined)
})

test('buildRustTree resolves an include in a nested macro_rules! where that macro is invoked, not where the outer one is', (t) => {
  const nested = 'macro_rules! outer { () => { macro_rules! inner { () => { include_str!("data.txt") } } } }\n'
  t.assert.deepStrictEqual(scanRustItems(nested).macros.map((m) => [m.name, m.includes.map((i) => i.path)]), [['outer', []], ['inner', ['data.txt']]])
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod macros;\nouter!();\npub mod sub;\n',
    'src/macros.rs': nested,
    'src/sub/mod.rs': 'pub mod user;\n',
    'src/sub/user.rs': 'pub fn f() -> &\'static str { inner!() }\n',
    'src/sub/data.txt': 'sub',
    'src/data.txt': 'a decoy rustc never reads',
  })
  t.assert.equal(edges('src/sub/user.rs')['include_str data.txt'], 'src/sub/data.txt')
  t.assert.equal(edges('src/lib.rs')['include_str data.txt'], undefined)
})

test('buildRustTree resolves an include in a macro_rules! body relative to each invoking file, and a manifest-relative one from the package root', (t) => {
  const { edges } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod macros;\nmod deep;\nconst B: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/data/blob.bin"));\n',
    'src/macros.rs': 'macro_rules! doc_of { () => { include_str!("data.txt") } }\n',
    'src/deep/mod.rs': 'pub fn show() -> &\'static str { doc_of!() }\n',
    'src/deep/data.txt': 'from deep\n',
    'src/data.txt': 'from src\n',
    'data/blob.bin': 'x',
  }, { formats: new Map([['src/deep/data.txt', 'resource'], ['src/data.txt', 'resource'], ['data/blob.bin', 'resource']]) })
  t.assert.deepStrictEqual(edges('src/deep/mod.rs'), { 'doc_of!': 'src/macros.rs', 'include_str data.txt': 'src/deep/data.txt' })
  t.assert.deepStrictEqual(edges('src/macros.rs'), {}) // not relative to the defining file
  // Without a Cargo context the package root is unknown: the manifest-relative include is not placed.
  t.assert.deepStrictEqual(edges('src/lib.rs'), { 'mod macros': 'src/macros.rs', 'mod deep': 'src/deep/mod.rs' })
})

// --- tree: includes ---

test('buildRustTree records include edges and edges to the file defining a macro invoked by bare name', (t) => {
  const { tree, edges, missing } = treeOf({
    'src/lib.rs': '#[macro_use]\nmod macros;\ninclude!("generated/consts.rs");\nconst T: &str = include_str!("../data/table.txt");\nfn f() { ready!(1); local!(); vec![1]; }\nmacro_rules! local { () => {} }\n',
    'src/macros.rs': 'macro_rules! ready { ($e:expr) => { $e } }\n',
    'src/generated/consts.rs': 'pub const LIMIT: u32 = 3;\n',
    'data/table.txt': 'a,b\n',
  }, { formats: new Map([['data/table.txt', 'resource']]) })
  t.assert.deepStrictEqual(missing, [])
  t.assert.deepStrictEqual(edges('src/lib.rs'), {
    'mod macros': 'src/macros.rs',
    'include generated/consts.rs': 'src/generated/consts.rs',
    'include_str ../data/table.txt': 'data/table.txt',
    'ready!': 'src/macros.rs', // `local!` is defined in this very file, `vec!` nowhere in the crate: no edges
  })
  t.assert.ok(!tree.resolutions.has('data/table.txt')) // an asset is carried, not scanned
})

test('buildRustTree resolves an include!d file\'s mods beside that file, and anchors its paths in the including module', (t) => {
  // Checked against rustc 1.94: a `mod bar;` there is `bar.rs` beside the included file, with no `<stem>/` step, as for a
  // `#[path]`-loaded one, and the includer's child module.
  const { edges, missing } = treeOf({
    'src/lib.rs': 'mod net;\npub struct Top;\n',
    'src/net/mod.rs': 'include!("gen/list.rs");\npub struct Conn;\n',
    'src/net/gen/list.rs': 'mod codes;\nuse self::codes::Code;\nuse super::Top;\nfn f() { crate::net::Conn::new(); codes::lookup(); }\n',
    'src/net/gen/codes.rs': 'pub struct Code;\npub fn lookup() {}\npub mod sub;\nuse crate::net::codes::Code as C;\n',
    'src/net/gen/codes/sub.rs': '',
    'src/net/codes.rs': 'pub struct Decoy;\n',
  })
  t.assert.deepStrictEqual(missing, [])
  t.assert.deepStrictEqual(edges('src/net/gen/list.rs'), {
    'mod codes': 'src/net/gen/codes.rs', // beside the included file, not src/net/codes.rs nor src/net/gen/list/codes.rs
    'self::codes::Code': 'src/net/gen/codes.rs',
    'super::Top': 'src/lib.rs', // `super` of `crate::net`, the module these tokens are in, is the root
    'crate::net::Conn::new': 'src/net/mod.rs',
    'codes::lookup': 'src/net/gen/codes.rs',
  })
  t.assert.deepStrictEqual(edges('src/net/gen/codes.rs'), { 'mod sub': 'src/net/gen/codes/sub.rs' }) // `crate::net::codes::Code` is this file: no self edge
})

test('collectRustFilesFromDisk follows include!, carries include_str!/include_bytes! assets with their format, and leaves a dead include alone', async (t) => {
  const baseDir = rustFixture('includes')
  const formats = new Map()
  const sources = await collectRustFilesFromDisk(baseDir, ['src/lib.rs'], { formats })
  t.assert.deepStrictEqual([...sources.keys()].toSorted(), ['README.md', 'data/blob.bin', 'data/table.txt', 'src/gated.rs', 'src/generated/consts.rs', 'src/lib.rs', 'src/macros.rs'])
  t.assert.deepStrictEqual([...formats].toSorted(), [['README.md', 'resource'], ['data/blob.bin', 'resource:base64'], ['data/table.txt', 'resource']])
  t.assert.equal(sources.get('data/blob.bin'), Buffer.from([0, 0xff, 0xfe, 1]).toString('base64'))
  t.assert.equal(sources.get('data/table.txt'), 'a,b\n1,2\n')
  // src/gated.rs, under `#![cfg(feature = "never")]`, is carried, but its `mod ghost;` and `use phantom_crate::…` are out.
  const { missing, unresolvedCrates, edges } = buildTree(sources, { roots: ['src/lib.rs'], baseDir, formats })
  t.assert.deepStrictEqual([missing, unresolvedCrates], [[], []])
  t.assert.deepStrictEqual(edges('src/lib.rs'), {
    'include_str ../README.md': 'README.md', // the crate docs' `#![doc = include_str!(…)]`
    'mod macros': 'src/macros.rs',
    'mod gated': 'src/gated.rs',
    'include generated/consts.rs': 'src/generated/consts.rs',
    'include_str ../data/table.txt': 'data/table.txt',
    'include_bytes ../data/blob.bin': 'data/blob.bin',
    'ready!': 'src/macros.rs',
  })
})
