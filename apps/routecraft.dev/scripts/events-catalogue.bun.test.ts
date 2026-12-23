import { describe, expect, test } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import * as ts from 'typescript'

import { CONTENT_DIR, ROOT } from './paths.ts'

const REPO_ROOT = path.resolve(ROOT, '..', '..')

interface EventRow {
  pattern: string
  events: string[]
}

const rows = JSON.parse(
  readFileSync(path.join(CONTENT_DIR, 'docs', '_data', 'events.json'), 'utf8'),
) as EventRow[]

/** The row whose events are families (`route:retry:*`) rather than names. */
const FAMILY_PATTERN = 'route:{operation}:**'
const FAMILY_PREFIX = 'route:'

const listed = new Set(
  rows
    .filter((row) => row.pattern !== FAMILY_PATTERN)
    .flatMap((row) =>
      row.events.map((event) => row.pattern.replace(/\*$/, event)),
    ),
)
const families = (
  rows.find((row) => row.pattern === FAMILY_PATTERN)?.events ?? []
).map((family) => `${FAMILY_PREFIX}${family}:`)

/** A name built around an id, as the reference writes it: `plugin:mcp:client:<id>:error`. */
function templateName(node: ts.TemplateExpression): string {
  return (
    node.head.text +
    node.templateSpans.map((span) => `<id>${span.literal.text}`).join('')
  )
}

/** Whether a name is only listened for: the first argument of `observe(...)` or `on(...)`. */
function isSubscribed(node: ts.Expression): boolean {
  let argument: ts.Expression = node
  while (ts.isAsExpression(argument.parent)) argument = argument.parent
  const call = argument.parent
  return (
    ts.isCallExpression(call) &&
    call.arguments[0] === argument &&
    ts.isPropertyAccessExpression(call.expression) &&
    ['observe', 'on', 'once'].includes(call.expression.name.text)
  )
}

/** The literal in `"some:event" as EventName`, which skips the declared map. */
function castEventName(node: ts.Node): string | undefined {
  return ts.isAsExpression(node) &&
    ts.isStringLiteralLike(node.expression) &&
    ts.isTypeReferenceNode(node.type) &&
    node.type.typeName.getText() === 'EventName' &&
    !isSubscribed(node)
    ? node.expression.text
    : undefined
}

/**
 * Every event name the packages declare in `EventDetailsMap`, the literals
 * cast to `EventName` past it, and the ones built around an id, which a
 * `string` key cannot declare.
 */
function emittedNames(): Set<string> {
  const names = new Set<string>()
  const templates = new Set<string>()
  for (const file of new Glob('packages/*/src/**/*.ts').scanSync(REPO_ROOT)) {
    const source = ts.createSourceFile(
      file,
      readFileSync(path.join(REPO_ROOT, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const visit = (node: ts.Node): void => {
      if (
        ts.isInterfaceDeclaration(node) &&
        node.name.text === 'EventDetailsMap'
      ) {
        for (const member of node.members) {
          if (member.name && ts.isStringLiteral(member.name)) {
            names.add(member.name.text)
          }
        }
      }
      if (ts.isTemplateExpression(node) && !isSubscribed(node)) {
        templates.add(templateName(node))
      }
      const literal = castEventName(node)
      if (literal !== undefined) names.add(literal)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  const namespaces = new Set([...names].map((name) => name.split(':')[0]))
  // A template ending in the variable picks between declared names
  // (`route:exchange:${outcome}`), so it introduces none of its own.
  for (const name of templates) {
    if (
      /^[a-z]+(:(<id>|[a-zA-Z-]+))+:[a-zA-Z-]+$/.test(name) &&
      namespaces.has(name.split(':')[0])
    ) {
      names.add(name)
    }
  }
  return names
}

const emitted = emittedNames()

describe('the events catalogue', () => {
  /**
   * @case Every event the framework can emit has an entry in the reference table
   * @preconditions Names read from each package's EventDetailsMap and from the templates that build one around an id; events.json as the docs site renders it
   * @expectedResult No emitted name is missing, so an event added without its row fails here
   */
  test('lists every emitted event', () => {
    const missing = [...emitted].filter(
      (name) =>
        !listed.has(name) &&
        !families.some((family) => name.startsWith(family)),
    )
    expect(missing.sort()).toEqual([])
  })

  /**
   * @case The reference table names no event the framework cannot emit
   * @preconditions Same two sets
   * @expectedResult Every listed name is emitted and every listed family has at least one event, so a removed or renamed event takes its row with it
   */
  test('lists nothing that is never emitted', () => {
    const stale = [...listed].filter((name) => !emitted.has(name))
    const empty = families.filter(
      (family) => ![...emitted].some((name) => name.startsWith(family)),
    )
    expect([...stale, ...empty].sort()).toEqual([])
  })
})
