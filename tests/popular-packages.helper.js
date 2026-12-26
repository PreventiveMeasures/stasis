// What src/entry.js prints in the fixture projects of the popular packages (tests/npm-fixtures.helper.js), whose versions
// differ but not this: a sample of each package's surface, that a bundle serving the wrong bytes would change.
export const expectedOutput = `${JSON.stringify([
  ['express.app', true],
  ['lodash.chunk', '[[1,2],[3,4],[5]]'],
  ['chalk.red', true],
  ['debug.fn', true],
  ['semver.gt', true],
  ['uuid.len', 36],
  ['axios.create', true],
  ['dotenv.parse', '{"A":"1","B":"2"}'],
  ['picocolors.green', true],
  ['nanoid.length', 21],
])}\n`
