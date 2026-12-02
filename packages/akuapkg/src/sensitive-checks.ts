/**
 * Schema `check:` expressions that read a sensitive input: an attribute
 * decorated `@ui(sensitive=True)` or `@ui(widget="password")`, what an
 * install host treats as sensitive.
 *
 * An install host keeps a sensitive value out of the render: the Package
 * sees a placeholder in its place, and the host puts the real value only
 * into the Secret key the placeholder lands in. A check on such a field
 * therefore checks the placeholder, never the value: a length check passes
 * by chance, a pattern check always fails. Presence still holds, because an
 * empty value stays empty, an unset one stays unset and a set one becomes a
 * non-empty placeholder. So a presence test is allowed (`x == ""`,
 * `x != ""`, `x != None`, `x is not None`, `not x`, `x` as a condition, and
 * `all v in [x, y] { v != "" }` or `any`); any other read is reported.
 *
 * Textual, like `package-stubs.ts`: it relies on the indentation every
 * `package.k` follows, follows attribute types through schemas of the same
 * file (and their parents), and ignores string contents and comments. It
 * does not see a value read through string interpolation, an alias, a list
 * of schemas, a union type, a mixin or another `.k` file: it catches the
 * mistake, it is not a proof.
 */

export interface SensitiveCheck {
  /** The schema whose `check:` block reads the input. */
  readonly schema: string
  /** The input as the check names it, `db_password` or `secrets.api_key`. */
  readonly input: string
  readonly line: number
  readonly column: number
  readonly message: string
}

interface Attribute {
  readonly sensitive: boolean
  /** The schema the attribute's type names, when it is a plain schema name. */
  readonly type: string | undefined
}

interface SchemaBlock {
  readonly name: string
  readonly parent: string | undefined
  readonly attributes: Map<string, Attribute>
  /** Offsets of the `check:` block's text in the masked source. */
  readonly checks: Array<{ readonly start: number; readonly end: number }>
}

/**
 * The source with string contents and comments blanked, so offsets, lines
 * and columns stay those of the source, and the spans of its strings. A
 * string keeps its quotes: `""` still reads as the empty string, a
 * non-empty one does not.
 */
const mask = (source: string) => {
  const out = source.split("")
  const strings: Array<{ readonly start: number; readonly end: number }> = []
  let index = 0
  const blank = (from: number, to: number) => {
    for (let at = from; at < to; at++) if (out[at] !== "\n") out[at] = " "
  }
  while (index < source.length) {
    const char = source[index]
    if (char === "#") {
      const end = source.indexOf("\n", index)
      const stop = end < 0 ? source.length : end
      blank(index, stop)
      index = stop
      continue
    }
    if (char === "\"" || char === "'") {
      const triple = source.startsWith(char.repeat(3), index)
      const quote = triple ? char.repeat(3) : char
      let at = index + quote.length
      while (at < source.length && !source.startsWith(quote, at)) {
        if (source[at] === "\\") at++
        else if (!triple && source[at] === "\n") break
        at++
      }
      const end = Math.min(at, source.length)
      blank(index + quote.length, end)
      strings.push({ start: index, end: end + quote.length })
      index = end + quote.length
      continue
    }
    index++
  }
  return { masked: out.join(""), strings }
}

const indentOf = (line: string) => line.length - line.trimStart().length

/** Line start offsets, for turning an offset into a 1-based line and column. */
const lineStarts = (source: string) => {
  const starts = [0]
  for (let index = 0; index < source.length; index++) if (source[index] === "\n") starts.push(index + 1)
  return starts
}

const position = (starts: ReadonlyArray<number>, offset: number) => {
  // The last line start at or before `offset`.
  let line = 0
  for (let high = starts.length - 1; line < high;) {
    const middle = Math.ceil((line + high) / 2)
    if ((starts[middle] ?? Infinity) <= offset) line = middle
    else high = middle - 1
  }
  return { line: line + 1, column: offset - (starts[line] ?? 0) + 1 }
}

const SCHEMA = /^schema\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?(?:\(\s*([\w.]+)\s*\))?\s*:/
const ATTRIBUTE = /^([A-Za-z_]\w*)\s*\??\s*:\s*([^=]*?)\s*(?:=.*)?$/
const SCHEMA_TYPE = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/

const parenBalance = (text: string) => text.split("(").length - text.split(")").length

/**
 * Whether a decorator, its text as in the masked source starting at
 * `start`, marks its attribute sensitive. The widget's value is read from
 * the source, where the mask left it.
 */
const marksSensitive = (source: string, masked: string, start: number, end: number) => {
  const text = masked.slice(start, end)
  if (!/^@ui\s*\(/.test(text)) return false
  if (/\bsensitive\s*=\s*True\b/.test(text)) return true
  const widget = /\bwidget\s*=\s*(?=["'])/.exec(text)
  return widget !== null && /^(["'])password\1/.test(source.slice(start + widget.index + widget[0].length))
}

const parseSchemas = (source: string, masked: string, strings: ReadonlyArray<{ start: number; end: number }>) => {
  const schemas = new Map<string, SchemaBlock>()
  const lines = masked.split("\n")
  const starts = lineStarts(masked)
  // Lines come in order and so do the spans: one cursor walks both.
  let span = 0
  const insideString = (offset: number) => {
    while (span < strings.length && (strings[span]?.end ?? 0) <= offset) span++
    const at = strings[span]
    return at !== undefined && at.start < offset && offset < at.end
  }
  let current: SchemaBlock | undefined
  let bodyIndent = 0
  let sensitive = false
  let decorator: number | undefined
  let depth = 0
  let checkFrom: number | undefined
  const closeCheck = (end: number) => {
    if (current !== undefined && checkFrom !== undefined) current.checks.push({ start: checkFrom, end })
    checkFrom = undefined
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ""
    const offset = starts[index] ?? 0
    const text = line.trim()
    // A blank line, or one that continues a multi-line string, says nothing about the structure.
    if (text === "" || insideString(offset)) continue
    const indent = indentOf(line)
    if (indent === 0) {
      closeCheck(offset)
      const header = SCHEMA.exec(text)
      current = header?.[1] === undefined
        ? undefined
        : { name: header[1], parent: header[2]?.split(".").at(-1), attributes: new Map(), checks: [] }
      if (current !== undefined) schemas.set(current.name, current)
      bodyIndent = 0
      sensitive = false
      depth = 0
      continue
    }
    if (current === undefined) continue
    if (bodyIndent === 0) bodyIndent = indent
    if (checkFrom !== undefined) {
      if (indent > bodyIndent) continue
      closeCheck(offset)
    }
    if (depth > 0) {
      // The rest of a multi-line decorator.
      depth = Math.max(0, depth + parenBalance(text))
      if (depth === 0 && decorator !== undefined) {
        sensitive ||= marksSensitive(source, masked, decorator, offset + line.length)
        decorator = undefined
      }
      continue
    }
    // The rest of an attribute's multi-line default.
    if (indent > bodyIndent) continue
    if (text.startsWith("@")) {
      const start = offset + indent
      depth = Math.max(0, parenBalance(text))
      if (depth === 0) sensitive ||= marksSensitive(source, masked, start, offset + line.length)
      else decorator = start
      continue
    }
    if (text === "check:") {
      checkFrom = offset + line.length + 1
      sensitive = false
      continue
    }
    const attribute = ATTRIBUTE.exec(text)
    if (attribute?.[1] !== undefined) {
      const type = (attribute[2] ?? "").trim()
      current.attributes.set(attribute[1], {
        sensitive,
        type: SCHEMA_TYPE.test(type) ? type.split(".").at(-1) : undefined
      })
    }
    sensitive = false
  }
  closeCheck(masked.length)
  return schemas
}

type Token = {
  readonly kind: "name" | "string" | "op" | "newline"
  readonly text: string
  readonly offset: number
  /** Bracket nesting the token sits in; a bracket itself sits outside the pair it opens or closes. */
  readonly depth: number
}

const TOKEN = /([A-Za-z_]\w*)|("""[^]*?"""|'''[^]*?'''|"[^"\n]*"|'[^'\n]*')|(\n)|(==|!=|<=|>=|\*\*|\/\/|[^\s\w])|\d[\w.]*/g

/** The tokens of a check block; a line break outside brackets ends a check expression. */
const tokens = (masked: string, start: number, end: number): ReadonlyArray<Token> => {
  const out: Array<Token> = []
  const text = masked.slice(start, end)
  let depth = 0
  for (const match of text.matchAll(TOKEN)) {
    const offset = start + (match.index ?? 0)
    if (match[1] !== undefined) {
      // A string prefix (`r"..."`) is not a name.
      const next = text[(match.index ?? 0) + match[1].length]
      if (/^[rRbBfF]+$/.test(match[1]) && (next === "\"" || next === "'")) continue
      out.push({ kind: "name", text: match[1], offset, depth })
    } else if (match[2] !== undefined) {
      out.push({ kind: "string", text: match[2].trim().replace(/^("""|'''|"|')|("""|'''|"|')$/g, ""), offset, depth })
    } else if (match[3] !== undefined) {
      if (depth === 0 && out.at(-1)?.kind !== "newline") out.push({ kind: "newline", text: "\n", offset, depth })
    } else if (match[4] !== undefined) {
      if (")]}".includes(match[4])) depth = Math.max(0, depth - 1)
      out.push({ kind: "op", text: match[4], offset, depth })
      if ("([{".includes(match[4])) depth++
    }
  }
  return out
}

/** Tokens a read ends at: the value is used as a whole, not looked into. */
const ENDS = new Set([")", "]", "}", ",", ":", "\n", "and", "or", "if", "else", "for"])
const ends = (token: Token | undefined) => token === undefined || ENDS.has(token.text)
/** Tokens a condition starts after: what follows is tested for truth. */
const CONDITIONS = new Set(["\n", "{", "and", "or", "not", "if", "else"])
const startsCondition = (token: Token | undefined) => token === undefined || CONDITIONS.has(token.text)
/** `""` or `None`: what an unset or empty sensitive input still is. */
const isNothing = (token: Token | undefined) =>
  (token?.kind === "string" && token.text === "") || (token?.kind === "name" && token.text === "None")
const isEquality = (token: Token | undefined) => token?.text === "==" || token?.text === "!="

/**
 * Whether the read spanning `start`..`end` only tests whether the input is
 * set. As a bare condition it must stand at `condition`, the depth whose
 * truth the check (or a quantifier body) tests: inside brackets, `or`,
 * `and` and `else` pass the value on, as in `len(name or x)`.
 */
const presence = (list: ReadonlyArray<Token>, start: number, end: number, condition: number) => {
  const before = list[start - 1]
  const after = list[end + 1]
  if (isEquality(after) && isNothing(list[end + 2]) && ends(list[end + 3])) return true
  if (isEquality(before) && isNothing(list[start - 2]) && ends(after)) return true
  if (after?.text === "is") {
    const none = list[end + 2]?.text === "not" ? end + 3 : end + 2
    if (list[none]?.text === "None" && ends(list[none + 1])) return true
  }
  return list[start]?.depth === condition && startsCondition(before) && ends(after)
}

/** The index of the bracket that closes the one at `open`. */
const closing = (list: ReadonlyArray<Token>, open: number) => {
  const pair: Readonly<Record<string, string>> = { "[": "]", "{": "}", "(": ")" }
  const want = pair[list[open]?.text ?? ""]
  let depth = 0
  for (let index = open; index < list.length; index++) {
    if (list[index]?.text === list[open]?.text) depth++
    else if (list[index]?.text === want && --depth === 0) return index
  }
  return -1
}

/**
 * Whether the read spanning `start`..`end` is an element of a list literal
 * whose quantifier only tests each element for presence:
 * `all value in [a, b] { value != "" }`, or `any`.
 */
const presenceOfElements = (list: ReadonlyArray<Token>, start: number, end: number) => {
  if (list[start - 1]?.text !== "[" && list[start - 1]?.text !== ",") return false
  if (list[end + 1]?.text !== "]" && list[end + 1]?.text !== ",") return false
  let open = start - 1
  for (let depth = 0; open >= 0; open--) {
    const text = list[open]?.text
    if (text === "]" || text === ")" || text === "}") depth++
    else if ((text === "[" || text === "(" || text === "{") && depth-- === 0) break
  }
  const variable = list[open - 2]
  if (list[open]?.text !== "[" || list[open - 1]?.text !== "in" || variable?.kind !== "name") return false
  if (list[open - 3]?.text !== "all" && list[open - 3]?.text !== "any") return false
  const body = closing(list, open) + 1
  if (list[body]?.text !== "{") return false
  const bodyEnd = closing(list, body)
  let reads = 0
  for (let index = body + 1; index < bodyEnd; index++) {
    if (list[index]?.text !== variable.text || list[index - 1]?.text === ".") continue
    reads++
    if (!presence(list, index, index, (list[body]?.depth ?? 0) + 1)) return false
  }
  return reads > 0
}

/** Attributes of `schema` and of the schemas it extends, nearest first. */
const lookup = (schemas: ReadonlyMap<string, SchemaBlock>, schema: string, name: string) => {
  const seen = new Set<string>()
  for (
    let at = schemas.get(schema);
    at !== undefined && !seen.has(at.name);
    at = at.parent === undefined ? undefined : schemas.get(at.parent)
  ) {
    seen.add(at.name)
    const attribute = at.attributes.get(name)
    if (attribute !== undefined) return attribute
  }
  return undefined
}

/** Every `check:` expression in `source` that reads a sensitive input's value. */
export const sensitiveChecks = (source: string): ReadonlyArray<SensitiveCheck> => {
  const { masked, strings } = mask(source)
  const schemas = parseSchemas(source, masked, strings)
  const starts = lineStarts(source)
  const found: Array<SensitiveCheck> = []
  for (const schema of schemas.values()) {
    for (const block of schema.checks) {
      const list = tokens(masked, block.start, block.end)
      for (let index = 0; index < list.length; index++) {
        const first = list[index]
        if (first?.kind !== "name" || list[index - 1]?.text === ".") continue
        // Follow `a.b.c` through the schemas the attributes' types name.
        const path: Array<string> = []
        let owner: string | undefined = schema.name
        let at = index
        while (owner !== undefined) {
          const name = list[at]
          if (name?.kind !== "name") break
          const attribute = lookup(schemas, owner, name.text)
          if (attribute === undefined) break
          path.push(name.text)
          if (attribute.sensitive) {
            if (!presence(list, index, at, 0) && !presenceOfElements(list, index, at)) {
              const input = path.join(".")
              const { column, line } = position(starts, first.offset)
              found.push({
                schema: schema.name,
                input,
                line,
                column,
                message: `check in schema ${schema.name} reads the sensitive input \`${input}\`: ` +
                  `an install host renders it as a placeholder, so only a presence test (\`${input} != ""\`) can hold; ` +
                  `validate the value in the application`
              })
            }
            break
          }
          if (list[at + 1]?.text !== ".") break
          owner = attribute.type
          at += 2
        }
      }
    }
  }
  return found
}
