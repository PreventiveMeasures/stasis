// An MDX document's ES module code as MDX 2 and 3 take it (micromark-extension-mdxjs-esm), read off its lines, the rest
// blanked so a parse's offsets are the document's: a block at the start of a line, out of any container, opening with
// `import ` or `export `, that interrupts no paragraph; it runs to a blank line, or on past one while the code so far
// would parse with more (an open brace, string or comment). Nothing in YAML frontmatter, a code fence or a `{…}`
// expression is one. Only the ESM imports: what the compiler adds (`react/jsx-runtime`, the MDX provider) is not, nor an
// image a remark plugin makes one of.

const BLANK = /^[ \t]*$/u
const ESM = /^(?:import|export) /u
const FRONTMATTER = /^---[ \t]*$/u
// MDX turns indented code off, so a construct may be indented any amount.
const FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/u
const HEADING = /^[ \t]*#{1,6}(?:[ \t]|$)/u
const THEMATIC_BREAK = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/u
const SETEXT_UNDERLINE = /^[ \t]*(?:=+|-+)[ \t]*$/u
const EXPRESSION_START = /^[ \t]*\{/u
// What may follow a tag or an expression on its line for the line to be one: more of them, each on the one line.
const FLOW_REST = /^[ \t]*(?:(?:<[^<>]*>|\{[^{}]*\})[ \t]*)*$/u
const FLOW_LINE = /^[ \t]*(?:<[^<>]*>|\{[^{}]*\})/u
const ESM_TYPES = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration'])

// Each line's bounds, its ending aside, past a byte order mark, as micromark reads them.
function linesOf(source) {
  const lines = []
  let start = source.charCodeAt(0) === 0xFE_FF ? 1 : 0
  for (const { index, 0: ending } of source.matchAll(/\r\n|\r|\n/gu)) {
    lines.push({ start, end: index })
    start = index + ending.length
  }
  lines.push({ start, end: source.length })
  return lines
}

// As acorn's error is raised at its end: the code so far would parse with more.
const wantsMore = (error, length) => error.labels?.some((label) => label.end >= length) ?? false

const blanked = (text) => text.replaceAll(/[^\r\n]/gu, ' ')

// `parse(source)`: oxc's `{ parsed, errors }` of a module, JSX on. The result is a parse of the document's ESM, with an
// error for each statement that is no import or export, which the compiler refuses.
export function parseMdx(source, parse) {
  const lines = linesOf(source)
  const text = (k) => source.slice(lines[k].start, lines[k].end)
  const blank = (k) => BLANK.test(text(k))
  const kept = []

  // An empty expression, or one of comments alone, is one too.
  const isExpression = (content) => {
    const bare = parse(content)
    if (bare.errors.length === 0 && bare.parsed.program.body.length === 0) return true
    const wrapped = `(${content}\n)`
    const { parsed, errors } = parse(wrapped)
    const [statement, ...rest] = parsed.program.body
    return errors.length === 0 && rest.length === 0 && statement?.type === 'ExpressionStatement' &&
      statement.expression.type === 'ParenthesizedExpression' && statement.expression.start === 0 && statement.expression.end === wrapped.length
  }
  // The line past a `{…}` expression at `open` that its line ends with, else null. It closes at the first `}` that
  // makes it parse, on whichever line.
  const pastExpression = (k, open) => {
    for (let close = source.indexOf('}', open + 1); close !== -1; close = source.indexOf('}', close + 1)) {
      if (!isExpression(source.slice(open + 1, close))) continue
      let at = k
      while (lines[at].end < close) at++
      return FLOW_REST.test(source.slice(close + 1, lines[at].end)) ? at + 1 : null
    }
    return null
  }
  // The line past the ESM block opening at line `k`: the next blank one, or EOF.
  const pastEsm = (k) => {
    let end = k + 1
    for (;;) {
      while (end < lines.length && !blank(end)) end++
      if (end === lines.length) return end
      const block = source.slice(lines[k].start, lines[end - 1].end)
      const { errors } = parse(block)
      if (errors.length === 0 || !wantsMore(errors[0], block.length)) return end
      end++
    }
  }

  let k = 0
  if (FRONTMATTER.test(text(0))) {
    const close = lines.findIndex((_, at) => at > 0 && FRONTMATTER.test(text(at)))
    if (close !== -1) k = close + 1
  }
  let fence = null
  // On a paragraph's line: the next continues it, unless it opens a construct that may interrupt one (not ESM).
  let paragraph = false
  while (k < lines.length) {
    const line = text(k)
    if (fence !== null) {
      const closing = FENCE.exec(line)
      if (closing !== null && closing[1][0] === fence[0] && closing[1].length >= fence.length && BLANK.test(closing[2])) fence = null
      k++
      continue
    }
    if (BLANK.test(line)) {
      paragraph = false
      k++
      continue
    }
    if (!paragraph && ESM.test(line)) {
      const end = pastEsm(k)
      kept.push([lines[k].start, lines[end - 1].end])
      k = end
      continue
    }
    const opening = FENCE.exec(line)
    // A backtick fence's info string holds no backtick.
    if (opening !== null && !(opening[1][0] === '`' && opening[2].includes('`'))) {
      fence = opening[1]
      paragraph = false
      k++
      continue
    }
    const past = EXPRESSION_START.test(line) ? pastExpression(k, source.indexOf('{', lines[k].start)) : null
    if (past !== null) {
      paragraph = false
      k = past
      continue
    }
    const closes = HEADING.test(line) || THEMATIC_BREAK.test(line) || (paragraph && SETEXT_UNDERLINE.test(line)) || (FLOW_LINE.test(line) && FLOW_REST.test(line))
    paragraph = !closes
    k++
  }

  let esm = ''
  let at = 0
  for (const [start, end] of kept) {
    esm += blanked(source.slice(at, start)) + source.slice(start, end)
    at = end
  }
  esm += blanked(source.slice(at))
  const { parsed, errors } = parse(esm)
  const refused = parsed.program.body.filter((node) => !ESM_TYPES.has(node.type))
    .map((node) => ({ message: `Unexpected \`${node.type}\` in code (at offset ${node.start}): only import/exports are supported`, severity: 'Error' }))
  return { parsed, errors: [...errors, ...refused], source: esm }
}
