// An MDX document's ES module code as MDX 2 and 3 take it (micromark-extension-mdxjs-esm), read off its lines, the rest
// blanked so a parse's offsets are the document's: a block at the start of a line, out of any container (a block quote,
// a list item), opening with `import ` or `export `, that continues no paragraph; it runs to a blank line, or on past one
// while the code so far would parse with more (an open brace, string or comment). Nothing in YAML frontmatter, a code
// fence or a `{…}` expression is one. A GFM table's rows are no paragraph, as remark-gfm (nextra's) reads them. Only the
// ESM imports: what the compiler adds (`react/jsx-runtime`, the MDX provider) is not, nor an image a remark plugin makes
// one of.

const BLANK = /^[ \t]*$/u
const ESM = /^(?:import|export) /u
const FRONTMATTER = /^---[ \t]*$/u
// MDX turns indented code off, so a construct may be indented any amount.
const FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/u
const HEADING = /^[ \t]*#{1,6}(?:[ \t]|$)/u
const THEMATIC_BREAK = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/u
const SETEXT_UNDERLINE = /^[ \t]*(?:=+|-+)[ \t]*$/u
const QUOTE = /^[ \t]*>/u
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)|$)/u
// What an item opens with to interrupt a paragraph: a bullet, or the number 1.
const INTERRUPTING_ITEM = /^(?:[-*+]|1[.)])$/u
const DELIMITER_ROW = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/u
const PIPE = /(?<!\\)\|/u
// A JSX tag (`<Name`, `</`, `<>`) or a `{…}` expression, at a line's first character past its indent.
const FLOW_START = /^[ \t]*(?:\{|<[\p{ID_Start}$_/>])/u
const TAG_START = /^<[\p{ID_Start}$_/>]/u
const SPREAD = /^\s*\.\.\./u
const ESM_TYPES = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration'])
const PARAGRAPH = 'paragraph'
const TABLE = 'table'
// Of an expression or a tag that runs on past the text read.
const MORE = -1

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

// Each UTF-16 unit a space, so offsets past an astral character hold.
const blanked = (text) => text.replaceAll(/[^\r\n]/gu, (char) => ' '.repeat(char.length))

// A place in a line, past its containers' markers: `at`, its index; `column`, the column there, a tab running to the next
// multiple of 4; and `pad`, the columns of a tab before it that a container took but part of (CommonMark's virtual
// spaces), the line's rest from it.
const START = { at: 0, column: 0, pad: 0 }
const restOf = (line, place) => ' '.repeat(place.pad) + line.slice(place.at)
const columnAt = (place) => place.column - place.pad
const advance = (line, column, at) => (line[at] === '\t' ? column + 4 - (column % 4) : column + 1)
function indentAt(line, place) {
  let column = place.column
  for (let at = place.at; line[at] === ' ' || line[at] === '\t'; at++) column = advance(line, column, at)
  return place.pad + column - place.column
}
// `place` past `width` columns of its indent, the rest of a tab taken in part its pad.
function pastColumns(line, place, width) {
  if (width <= place.pad) return { ...place, pad: place.pad - width }
  let left = width - place.pad
  let { at, column } = place
  while (left > 0 && (line[at] === ' ' || line[at] === '\t')) {
    const next = advance(line, column, at++)
    if (next - column > left) return { at, column: next, pad: next - column - left }
    left -= next - column
    column = next
  }
  return { at, column, pad: 0 }
}
// `place` past `count` characters of its rest, its pad's first.
function pastChars(line, place, count) {
  if (count <= place.pad) return { ...place, pad: place.pad - count }
  let { at, column } = place
  for (let left = count - place.pad; left > 0; left--) column = advance(line, column, at++)
  return { at, column, pad: 0 }
}
// `place` past a block quote's marker and the space after it, or a column of a tab, else null.
function pastQuote(line, place) {
  const marker = QUOTE.exec(restOf(line, place))
  if (marker === null) return null
  const after = pastChars(line, place, marker[0].length)
  return line[after.at] === ' ' ? pastChars(line, after, 1) : line[after.at] === '\t' ? pastColumns(line, after, 1) : after
}

const isFence = (rest) => {
  const opening = FENCE.exec(rest)
  // A backtick fence's info string holds no backtick.
  return opening !== null && !(opening[1][0] === '`' && opening[2].includes('`'))
}
const cellsOf = (row) => {
  const cells = row.trim().split(PIPE)
  if (cells[0] === '') cells.shift()
  if (cells.at(-1) === '') cells.pop()
  return cells.length
}

// `parse(source)`: oxc's `{ parsed, errors }` of a module, JSX on. The result is a parse of the document's ESM, with an
// error for each statement that is no import or export, which the compiler refuses.
export function parseMdx(source, parse) {
  const lines = linesOf(source)
  const text = (k) => source.slice(lines[k].start, lines[k].end)
  const blank = (k) => BLANK.test(text(k))
  // The line ending at `offset`, a line ending's or the source's end.
  const lineAt = (offset) => {
    let low = 0
    let high = lines.length - 1
    while (low < high) {
      const mid = (low + high) >> 1
      if (lines[mid].end < offset) low = mid + 1
      else high = mid
    }
    return low
  }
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
  // Past the `{…}` expression at `open` of `src`: its first `}` that makes it parse, as MDX's acorn-backed factory ends
  // one, a tag's spread (`{...props}`) too; MORE if none does.
  const expressionEnd = (src, open, inTag) => {
    for (let close = src.indexOf('}', open + 1); close !== -1; close = src.indexOf('}', close + 1)) {
      const content = src.slice(open + 1, close)
      if (isExpression(inTag && SPREAD.test(content) ? content.replace(SPREAD, '') : content)) return close + 1
    }
    return MORE
  }
  // Past the JSX tag at `open` of `src`: its `>`, out of an attribute's string or expression, on whichever line; null
  // where a `<` comes first (no tag: an element is an attribute's value only in braces), MORE where `src` ends first.
  const tagEnd = (src, open) => {
    for (let at = open + 1; at < src.length;) {
      const char = src[at]
      if (char === '>') return at + 1
      if (char === '<') return null
      if (char === '"' || char === "'") {
        const close = src.indexOf(char, at + 1)
        if (close === -1) return MORE
        at = close + 1
      } else if (char === '{') {
        at = expressionEnd(src, at, true)
        if (at === MORE) return MORE
      } else {
        at++
      }
    }
    return MORE
  }
  // The line past the tags and expressions from `at` on that their last line ends with, else null: a line of them alone
  // is flow (MDX's JSX and expression blocks), any other a paragraph's; past an expression, only a tag. `src` is the
  // document from offset `base` on, as its containers hold it; MORE where it ends in an expression or a tag.
  const pastFlow = (src, base, at) => {
    let expression = false
    for (;;) {
      while (src[at] === ' ' || src[at] === '\t') at++
      if (at === src.length || src[at] === '\n' || src[at] === '\r') return lineAt(base + at) + 1
      const opensTag = TAG_START.test(src.slice(at, at + 2))
      if (!opensTag && (src[at] !== '{' || expression)) return null
      at = opensTag ? tagEnd(src, at) : expressionEnd(src, at, false)
      if (at === null || at === MORE) return at
      expression = !opensTag
    }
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
  // Whether line `index`, lazy (its `rest` from `place`, past the containers it continues), opens a container, any list
  // item, or a block that interrupts a paragraph: not ESM, a setext underline or a table's delimiter row (no lazy line
  // is one).
  const interrupts = (index, place, rest) => {
    if (QUOTE.test(rest) || ITEM.test(rest) || HEADING.test(rest) || THEMATIC_BREAK.test(rest) || isFence(rest)) return true
    return FLOW_START.test(rest) && pastFlow(source, 0, lines[index].start + place.at) > 0
  }

  let k = 0
  // Past one closed, frontmatter; of one left open, remark-frontmatter's attempt leaves no container recognized after.
  let containersOff = false
  if (FRONTMATTER.test(text(0))) {
    const close = lines.findIndex((_, at) => at > 0 && FRONTMATTER.test(text(at)))
    if (close === -1) containersOff = true
    else k = close + 1
  }
  // The containers open, a block quote or a list item (`width`, its content's column); the fence open in `depth` of
  // them; and the leaf block the last line is of, a paragraph, which a line may continue lazily, or a table, or none,
  // with the paragraph's last line, a table's head row should the line after be its delimiter row.
  let containers = []
  let fence = null
  let leaf = null
  let head = null
  // How many of the containers `line` continues, a quote by its marker, an item by its indent or a blank line (but an
  // item opened empty, past a blank line, ends: it may open with one); and the place past them.
  const continued = (line) => {
    let place = START
    let matched = 0
    for (const container of containers) {
      if (container.quote) {
        const past = pastQuote(line, place)
        if (past === null) break
        place = past
      } else if (!BLANK.test(restOf(line, place))) {
        if (container.pastBlank || indentAt(line, place) < container.width) break
        place = pastColumns(line, place, container.width)
      }
      matched++
    }
    return { matched, place }
  }
  // The line past the tags and expressions line `k` opens with (from `place`, in the containers), else null. In
  // containers, read as they hold them: on over as many of the lines after it that continue them as it takes, their
  // markers blanked.
  const pastFlowAt = (k, place) => {
    const at = lines[k].start + place.at
    if (containers.length === 0) {
      const past = pastFlow(source, 0, at)
      return past === MORE ? null : past
    }
    let held = text(k).slice(place.at)
    let next = k + 1
    for (let take = 1; ; take *= 2) {
      const past = pastFlow(held, at, 0)
      if (past !== MORE) return past
      const before = next
      for (const stop = Math.min(lines.length, next + take); next < stop; next++) {
        const line = text(next)
        const inner = continued(line)
        if (inner.matched < containers.length) break
        held += source.slice(lines[next - 1].end, lines[next].start) + ' '.repeat(inner.place.at) + line.slice(inner.place.at)
      }
      if (next === before) return null
    }
  }
  while (k < lines.length) {
    const line = text(k)
    let { matched, place } = continued(line)
    let rest = restOf(line, place)
    for (const container of containers.slice(0, matched)) {
      container.pastBlank = BLANK.test(line) && container.opensEmpty
      if (!BLANK.test(line)) container.opensEmpty = false
    }
    if (fence !== null && fence.depth <= matched) {
      const closing = FENCE.exec(rest)
      if (closing !== null && closing[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length && BLANK.test(closing[2])) fence = null
      k++
      continue
    }
    // A fence ends with its container.
    fence = null
    if (matched < containers.length) {
      // A lazy line, of the paragraph, a table's head row should the next line be its delimiter row.
      if (leaf === PARAGRAPH && !BLANK.test(rest) && !interrupts(k, place, rest)) {
        head = rest
        k++
        continue
      }
      containers = containers.slice(0, matched)
      leaf = null
    }
    if (leaf === PARAGRAPH && head !== null && DELIMITER_ROW.test(rest) && (PIPE.test(head) || PIPE.test(rest)) && cellsOf(head) === cellsOf(rest)) {
      leaf = TABLE
      k++
      continue
    }
    // A paragraph's setext underline opens no item.
    while (!containersOff && !(leaf === PARAGRAPH && SETEXT_UNDERLINE.test(rest)) && !THEMATIC_BREAK.test(rest)) {
      const quoted = pastQuote(line, place)
      if (quoted !== null) {
        containers.push({ quote: true })
        place = quoted
        rest = restOf(line, place)
        leaf = null
        continue
      }
      const item = ITEM.exec(rest)
      if (item === null) break
      const after = pastChars(line, place, item[0].length)
      const empty = BLANK.test(restOf(line, after))
      if (leaf === PARAGRAPH && (empty || !INTERRUPTING_ITEM.test(item[2]))) break
      // Its content's column, from the container's: MDX turns indented code off, so past all the whitespace after its
      // marker, or the one column past it of an item opened empty.
      const width = empty ? columnAt(pastChars(line, place, item[1].length + item[2].length)) + 1 - columnAt(place) : columnAt(after) - columnAt(place)
      containers.push({ width, opensEmpty: empty, pastBlank: false })
      place = after
      rest = restOf(line, place)
      leaf = null
    }
    if (BLANK.test(rest)) {
      leaf = null
      k++
      continue
    }
    if (containers.length === 0 && leaf !== PARAGRAPH && ESM.test(line)) {
      const end = pastEsm(k)
      kept.push([lines[k].start, lines[end - 1].end])
      leaf = null
      k = end
      continue
    }
    if (isFence(rest)) {
      fence = { marker: FENCE.exec(rest)[1], depth: containers.length }
      leaf = null
      k++
      continue
    }
    const past = FLOW_START.test(rest) ? pastFlowAt(k, place) : null
    if (past !== null) {
      leaf = null
      k = past
      continue
    }
    if (HEADING.test(rest) || THEMATIC_BREAK.test(rest) || (leaf === PARAGRAPH && SETEXT_UNDERLINE.test(rest))) {
      leaf = null
    } else if (leaf !== TABLE) {
      leaf = PARAGRAPH
      head = rest
    }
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
