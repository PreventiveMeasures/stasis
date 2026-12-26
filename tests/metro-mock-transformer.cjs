'use strict'

// Stand-in for `metro-transform-worker`, telling the StasisMetro transformer tests which bytes it was handed.
exports.transform = (config, projectRoot, filename, data) => ({ received: data.toString('utf8') })

exports.getCacheKey = () => 'mock-base-cache-key'
