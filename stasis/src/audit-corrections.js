import { satisfies, valid } from '@preventive/upstream/semver.js'

// Each `range` is VERIFIED: widen it only after re-checking `file` and the `integrity` of each copy of it.
export const CORRECTIONS = Object.freeze([
  {
    // A throwing stub, none of ws's WebSocket code; every copy through 8.22.0 is one of these two.
    ecosystem: 'npm',
    name: 'ws',
    file: 'browser.js',
    range: '<=8.22.0',
    integrity: [
      'sha512-98uEc4/THUpHCA7AQwBKLHHmxV6leyGmPkDAYZsoBiigxjKL8//TIb/oUKDUJLc+s/pwdGA9LR0F9e7nZHfXUQ==', // `function ()`: 6.0.0 - 6.1.1, 7.3.1 - 8.22.0
      'sha512-F7vx6oiX9vsFoxNPTudk20Hjp7IzJePAJCYaSoX9FMJ2JaGVcFx4Bkw5W7+I3a1DsonitnosbpuG1qAMsUwH7w==', // `function()`: 6.1.2 - 7.3.0
    ],
  },
  {
    // Re-exports the native fetch, none of node-fetch's code; browser.js ships only from 2.0.0 through 2.7.0.
    ecosystem: 'npm',
    name: 'node-fetch',
    file: 'browser.js',
    range: '<=2.7.0',
    integrity: [
      'sha512-uCZB0X6rUVIf5lZU2NN9/Z1Fd6cPCLg4M9eduYxOgSP3QZNwi0/xSa/s6AUFtvLz4y4MK02SJihOIhDoFIzdiA==', // 2.0.0 - 2.1.1
      'sha512-toQ4RDdyjsAxTaxnaLs2AE56rXws+jMZV896U8pP0MSuKRiq8ZGKkOTMsvyCJoAJTbrgoQpr89H2n8+Z1ALcYA==', // 2.1.2
      'sha512-LOd+I1R3xYSCHFN9oj3xeN3wa7fYYx5XQKTiKkvWn4dSYVgHI2jsXZp0mJt5KlQg3ECXXh5UtpEW7kGu1dG/aQ==', // 2.2.0 - 2.2.1
      'sha512-2yo4Ysl+g09ocycwEBcN7IkSvM/KPpO9CW+1FI+0QfzvWJfaQepo+WEqn1/o5Og1weM14flcdv23hqZtxFXFUw==', // 2.3.0 - 2.6.0
      'sha512-WgHaZJVwFovVrKVySaKzxzXssn5kY8y3x8NJThodDRL9nwUxV7Q1z/RRzuLZ2lNkxabHLpG/l+vu7KQ2tGbP8g==', // 2.6.1 - 2.6.7
      'sha512-84sQFcu3uzgEsJOjIhz6tE8vInV1STCA4sX5EI9NK3Tt8n/Kb1serbKMz+YkdOAuCspHRiSUW2qV01z0wOgIXg==', // 2.6.8
      'sha512-SkBfLO20d2Ngr6nhxgh/Pt6Yqe6oW8EB99KSPq0lrW0se8jIiRF3YpOe7hHbfNWxuNCsKoZZT98uCJI9OJAa/Q==', // 2.6.9 - 2.7.0
    ],
  },
].map((correction) => Object.freeze({ ...correction, integrity: Object.freeze(correction.integrity) })))

// Never code, though the graph records resolver reads of `package.json` (react-native scans its siblings' for Haste).
const MANIFESTS = Object.fromEntries([
  [['npm', 'npm:directory'], ['package.json']],
  [['cargo', 'cargo-git', 'cargo-unknown'], ['Cargo.toml', 'Cargo.lock', '.cargo-checksum.json']],
  [['composer'], ['composer.json', 'composer.lock']],
  [['soldeer', 'github'], ['package.json', 'foundry.toml', 'remappings.txt', 'soldeer.toml']],
].flatMap(([ecosystems, names]) => ecosystems.map((ecosystem) => [ecosystem, new Set(names)])))

// The one rule package presence, the reason column and the --why graph share.
export function isEvidenceFile(name, version, rel, ecosystem = 'npm') {
  if (MANIFESTS[ecosystem]?.has(rel.slice(rel.lastIndexOf('/') + 1))) return false
  // An unknown or unparsable version is never corrected: fail closed, the package stays audited.
  return !CORRECTIONS.some((correction) => correction.ecosystem === ecosystem && correction.name === name
    && correction.file === rel && valid(version) && satisfies(version, correction.range))
}
