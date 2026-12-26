'use strict'

// Stand-in for `metro-transform-worker`'s JS path, for the StasisMetro transformer tests: requires
// `config.babelTransformerPath` from its own dir, hands it the source, then collects the dependencies of the AST it
// returns, as Metro's collectDependencies does: each `require` whose argument evaluates to a string with confidence (a
// template, a concatenation), its specifier replaced with a dependency-map lookup. Returns the config it was handed, the
// dependencies, and the one JS output the worker has, with no code.
const { traverse, types: t } = require('@babel/core')

exports.transform = async (config, projectRoot, filename, data, options) => {
  const { ast } = await require(config.babelTransformerPath).transform({
    filename,
    options: { ...options, projectRoot },
    plugins: [],
    src: data.toString('utf8'),
  })
  const dependencies = []
  const register = (name) => {
    if (!dependencies.some((dep) => dep.name === name)) dependencies.push({ name, data: { key: name } })
    return t.memberExpression(t.identifier('_dependencyMap'), t.numericLiteral(dependencies.findIndex((dep) => dep.name === name)), true)
  }
  traverse(ast, {
    ImportDeclaration(path) {
      register(path.node.source.value)
    },
    CallExpression(path) {
      if (!path.get('callee').isIdentifier({ name: 'require' })) return
      const evaluated = path.get('arguments.0').evaluate()
      if (evaluated.confident && typeof evaluated.value === 'string') path.node.arguments[0] = register(evaluated.value)
    },
  })
  return { config, dependencies, output: [{ type: 'js/module', data: {} }] }
}

exports.getCacheKey = () => 'mock-worker-cache-key'
