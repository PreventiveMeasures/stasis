// An MDX document's ESM, found as @mdx-js/mdx finds it with remark-frontmatter and remark-gfm (nextra's setup). The rest
// of the document is blanked, so offsets stay the document's.

const ESM = /^(?:import|export) /u
const FRONTMATTER = /^---[ \t]*$/u
const BLANK = /^ *$/u
// MDX turns indented code off, so any of these may be indented.
const FENCE = /^ *(`{3,}|~{3,})(.*)$/u
const HEADING = /^ *#{1,6}(?: |$)/u
const BREAK = /^ *([-*_])(?: *\1){2,} *$/u
const SETEXT = /^ *(?:=+|-+) *$/u
const QUOTE = /^ *> ?/u
const ITEM = /^ *([-*+]|\d{1,9}[.)])(?: +|$)/u
const INTERRUPTING_ITEM = /^(?:[-*+]|1[.)])$/u
const DELIMITER_ROW = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/u
const PIPE = /(?<!\\)\|/u
const FLOW = /^ *(?:\{|<[\p{ID_Start}$_/>])/u
const TAG = /^<[\p{ID_Start}$_/>]/u
const SPREAD = /^\s*\.\.\./u
const ESM_TYPES = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration'])
const PARAGRAPH = 'paragraph'
const TABLE = 'table'
const MORE = -1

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

// Tab stops every 4 columns, so a container can take part of a tab, as CommonMark allows.
function expandTabs(line) {
  if (!line.includes('\t')) return line
  let out = ''
  for (const char of line) out += char === '\t' ? ' '.repeat(4 - (out.length % 4)) : char
  return out
}

// Per UTF-16 unit, so offsets past an astral character hold.
const blanked = (text) => text.replaceAll(/[^\r\n]/gu, (char) => ' '.repeat(char.length))
const indentOf = (line) => /^ */u.exec(line)[0].length
const cellsOf = (row) => row.trim().replace(/^\|/u, '').replace(/(?<!\\)\|$/u, '').split(PIPE).length
const isFence = (rest) => {
  const opening = FENCE.exec(rest)
  return opening !== null && !(opening[1][0] === '`' && opening[2].includes('`'))
}

// `parse(source)` gives oxc's `{ parsed, errors }` for a JSX module.
export function parseMdx(source, parse) {
  const bounds = linesOf(source)
  const raw = bounds.map(({ start, end }) => source.slice(start, end))
  const lines = raw.map(expandTabs)
  const whole = lines.join('\n')
  const starts = [0]
  for (const line of lines) starts.push(starts.at(-1) + line.length + 1)

  const isExpression = (content) => {
    const bare = parse(content)
    if (bare.errors.length === 0 && bare.parsed.program.body.length === 0) return true
    const { parsed, errors } = parse(`(${content}\n)`)
    return errors.length === 0 && parsed.program.body.length === 1 && parsed.program.body[0].expression?.type === 'ParenthesizedExpression'
  }
  // MDX ends an expression at the first `}` where it parses.
  const expressionEnd = (src, open, inTag) => {
    for (let close = src.indexOf('}', open); close !== -1; close = src.indexOf('}', close + 1)) {
      const content = src.slice(open + 1, close)
      if (isExpression(inTag ? content.replace(SPREAD, '') : content)) return close + 1
    }
    return MORE
  }
  // A `<` before the `>` makes it no tag: an element can only be an attribute's value inside braces.
  const tagEnd = (src, open) => {
    for (let at = open + 1; at < src.length; at++) {
      if (src[at] === '>') return at + 1
      if (src[at] === '<') return null
      if (src[at] === '"' || src[at] === "'") {
        at = src.indexOf(src[at], at + 1)
        if (at === -1) return MORE
      } else if (src[at] === '{') {
        const end = expressionEnd(src, at, true)
        if (end === MORE) return MORE
        at = end - 1
      }
    }
    return MORE
  }
  // Tags and expressions alone on their lines are flow, not text; after an expression, only a tag may follow. Returns
  // the offset where the flow's last line ends, null for text, or MORE if `src` ends inside it.
  const flowEnd = (src) => {
    let at = 0
    let expression = false
    for (;;) {
      while (src[at] === ' ') at++
      if (at === src.length || src[at] === '\n') return at
      const tag = TAG.test(src.slice(at, at + 2))
      if (!tag && (src[at] !== '{' || expression)) return null
      at = tag ? tagEnd(src, at) : expressionEnd(src, at, false)
      if (at === null || at === MORE) return at
      expression = !tag
    }
  }
  // ESM runs to a blank line, or past it while acorn would read on (its error at the end).
  const pastEsm = (k) => {
    let end = k + 1
    for (;;) {
      while (end < lines.length && !BLANK.test(lines[end])) end++
      if (end === lines.length) return end
      const block = source.slice(bounds[k].start, bounds[end - 1].end)
      if (!parse(block).errors[0]?.labels?.some((label) => label.end >= block.length)) return end
      end++
    }
  }

  let k = 0
  // An unclosed `---` makes remark-frontmatter's attempt leave no container recognized.
  let containersOff = false
  if (FRONTMATTER.test(lines[0])) {
    const close = lines.findIndex((line, at) => at > 0 && FRONTMATTER.test(line))
    if (close === -1) containersOff = true
    else k = close + 1
  }
  let containers = []
  let fence = null
  let leaf = null
  // The paragraph's last line: a table's head row if the next line is its delimiter row.
  let head = null

  const continued = (at) => {
    let rest = lines[at]
    let matched = 0
    for (const container of containers) {
      if (container.quote) {
        const marker = QUOTE.exec(rest)
        if (marker === null) break
        rest = rest.slice(marker[0].length)
      } else if (!BLANK.test(rest)) {
        // An item that opened empty ends after a blank line.
        if (container.pastBlank || indentOf(rest) < container.width) break
        rest = rest.slice(container.width)
      }
      matched++
    }
    return { matched, rest }
  }
  // Out of containers, flow runs on in the document; in them, on the lines that continue them, held by doubling so a
  // long container stays linear.
  const pastFlow = (at, rest) => {
    const outside = containers.length === 0
    let held = outside ? whole.slice(starts[at]) : rest
    let next = outside ? lines.length : at + 1
    for (let take = 1; ; take *= 2) {
      const end = flowEnd(held)
      if (end !== MORE) return end === null ? null : at + held.slice(0, end).split('\n').length
      const from = next
      for (; next < Math.min(lines.length, from + take); next++) {
        const inner = continued(next)
        if (inner.matched < containers.length) break
        held += `\n${inner.rest}`
      }
      if (next === from) return null
    }
  }
  // On a lazy line, any list item opens a container.
  const opens = (at, rest) => QUOTE.test(rest) || ITEM.test(rest) || HEADING.test(rest) || BREAK.test(rest) || isFence(rest) ||
    (FLOW.test(rest) && pastFlow(at, rest) !== null)

  const kept = []
  while (k < lines.length) {
    let { matched, rest } = continued(k)
    for (const container of containers.slice(0, matched)) {
      container.pastBlank = BLANK.test(rest) && container.opensEmpty
      if (!BLANK.test(rest)) container.opensEmpty = false
    }
    if (fence !== null && fence.depth <= matched) {
      const closing = FENCE.exec(rest)
      if (closing?.[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length && BLANK.test(closing[2])) fence = null
      k++
      continue
    }
    fence = null
    if (matched < containers.length) {
      if (leaf === PARAGRAPH && !BLANK.test(rest) && !opens(k, rest)) {
        head = rest
        k++
        continue
      }
      containers = containers.slice(0, matched)
      leaf = null
    }
    if (leaf === PARAGRAPH && DELIMITER_ROW.test(rest) && (PIPE.test(head) || PIPE.test(rest)) && cellsOf(head) === cellsOf(rest)) {
      leaf = TABLE
      k++
      continue
    }
    while (!(leaf === PARAGRAPH && SETEXT.test(rest)) && !BREAK.test(rest)) {
      const quote = containersOff ? null : QUOTE.exec(rest)
      if (quote !== null) {
        containers.push({ quote: true })
        rest = rest.slice(quote[0].length)
      } else {
        const item = containersOff ? null : ITEM.exec(rest)
        if (item === null) break
        const empty = BLANK.test(rest.slice(item[0].length))
        if (leaf === PARAGRAPH && (empty || !INTERRUPTING_ITEM.test(item[1]))) break
        // With indented code off, content starts after all the spaces past the marker.
        containers.push({ width: empty ? item[0].trimEnd().length + 1 : item[0].length, opensEmpty: empty })
        rest = rest.slice(item[0].length)
      }
      leaf = null
    }

    let next = k + 1
    const past = FLOW.test(rest) ? pastFlow(k, rest) : null
    if (BLANK.test(rest)) {
      leaf = null
    } else if (containers.length === 0 && leaf !== PARAGRAPH && ESM.test(raw[k])) {
      next = pastEsm(k)
      kept.push([bounds[k].start, bounds[next - 1].end])
      leaf = null
    } else if (isFence(rest)) {
      fence = { marker: FENCE.exec(rest)[1], depth: containers.length }
      leaf = null
    } else if (past !== null) {
      next = past
      leaf = null
    } else if (HEADING.test(rest) || BREAK.test(rest) || (leaf === PARAGRAPH && SETEXT.test(rest))) {
      leaf = null
    } else if (leaf !== TABLE) {
      leaf = PARAGRAPH
      head = rest
    }
    k = next
  }

  let esm = blanked(source)
  for (const [start, end] of kept) esm = esm.slice(0, start) + source.slice(start, end) + esm.slice(end)
  const { parsed, errors } = parse(esm)
  const refused = parsed.program.body.filter((node) => !ESM_TYPES.has(node.type))
    .map((node) => ({ message: `Unexpected \`${node.type}\` in code (at offset ${node.start}): only import/exports are supported`, severity: 'Error' }))
  return { parsed, errors: [...errors, ...refused], source: esm }
}
