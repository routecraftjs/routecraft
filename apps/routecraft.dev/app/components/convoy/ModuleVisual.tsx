import clsx from 'clsx'
import type { ComponentType, ReactNode } from 'react'

import { Actor, Glyph, type GlyphName } from '@/components/convoy/Glyph'

/**
 * Stylised pictures for the Convoy modules. Each shows one idea and none of
 * them resembles the product's real screens, which stay out of marketing
 * pages. They repeat what the text beside them says, so ModuleVisual hides
 * them from assistive technology.
 */

export type ModuleId =
  'desk' | 'recall' | 'policy' | 'access' | 'console' | 'records'

function Card({
  children,
  active = false,
  flush = false,
  className,
}: {
  children: ReactNode
  active?: boolean
  flush?: boolean
  className?: string
}) {
  return (
    <div
      className={clsx(
        'border bg-paper shadow-[0_16px_34px_-24px_rgb(22_23_28/0.55)]',
        active ? 'border-cobalt-500' : 'border-ink/20',
        !flush && 'p-4',
        className,
      )}
    >
      {children}
    </div>
  )
}

function CardText({ children }: { children: ReactNode }) {
  return (
    <p
      className="font-editorial text-[1.02rem] leading-snug text-balance text-ink"
      style={{ fontVariationSettings: '"opsz" 36, "SOFT" 50' }}
    >
      {children}
    </p>
  )
}

/** A grey bar standing in for a line of text. */
function Line({ className }: { className: string }) {
  return <div className={clsx('h-1.5 bg-ink/15', className)} />
}

function Connector() {
  return <div className="ml-[calc(8%+2rem)] h-5 w-0.5 bg-cobalt-500" />
}

function DeskVisual() {
  return (
    <div>
      <Card className="mr-[12%] flex items-center gap-3.5">
        <Actor kind="person" />
        <CardText>Customer: where is my order?</CardText>
      </Card>
      <Connector />
      <Card active className="ml-[8%] flex items-center gap-3.5">
        <Actor kind="agent" />
        <div className="grid flex-1 gap-2">
          <CardText>Agent finds it and writes the answer</CardText>
          <Line className="w-11/12" />
          <Line className="w-2/3" />
        </div>
      </Card>
      <Connector />
      <Card className="mr-[18%] flex items-center gap-3.5">
        <Actor kind="person" />
        <CardText>Support lead approves</CardText>
      </Card>
    </div>
  )
}

function RecallVisual() {
  return (
    <div>
      <Card className="mr-[14%] flex items-center gap-3.5">
        <Actor kind="person" />
        <CardText>What did we agree with this supplier?</CardText>
      </Card>
      <Connector />
      <Card active className="ml-[8%] grid gap-3">
        <p className="font-editorial text-[1.15rem] leading-snug text-ink">
          <span className="bg-cobalt-500/15 box-decoration-clone px-1.5 py-0.5">
            Thirty days, from January
          </span>
        </p>
        <Line className="w-11/12" />
        <Line className="w-3/5" />
      </Card>
      <div className="mt-4 ml-[8%] flex flex-wrap gap-2">
        {['the contract', 'the ticket', 'the policy'].map((source) => (
          <span
            key={source}
            className="flex items-center gap-2 border border-ink/20 bg-paper px-2.5 py-1.5 font-mono text-[0.7rem] text-ink"
          >
            <Glyph name="document" className="h-3.5 w-3.5 text-cobalt-500" />
            {source}
          </span>
        ))}
      </div>
    </div>
  )
}

const POLICY_ROWS: Array<{
  action: string
  result: string
  glyph: GlyphName
  className: string
}> = [
  {
    action: 'Send a reminder',
    result: 'goes through',
    glyph: 'check',
    className: 'border-cobalt-500 bg-cobalt-500 text-paper',
  },
  {
    action: 'Pay a large invoice',
    result: 'waits for approval',
    glyph: 'clock',
    className: 'border-ink bg-paper text-ink',
  },
  {
    action: 'Share customer data',
    result: 'stays inside',
    glyph: 'cross',
    className: 'border-dashed border-ink/55 text-ink/70',
  },
]

function PolicyVisual() {
  return (
    <div className="grid gap-3.5">
      {POLICY_ROWS.map(({ action, result, glyph, className }) => (
        <div
          key={action}
          className="grid grid-cols-[1.1fr_1.5rem_1fr] items-center"
        >
          <Card className="h-full">
            <CardText>{action}</CardText>
          </Card>
          <div className="relative h-0.5 bg-ink/20">
            <div className="absolute top-1/2 left-1/2 h-14 w-1 -translate-x-1/2 -translate-y-1/2 bg-ink" />
          </div>
          <div
            className={clsx(
              'flex h-full items-center gap-2 border p-3 text-[0.9rem] leading-tight font-semibold',
              className,
            )}
          >
            <Glyph name={glyph} className="h-4 w-4" />
            {result}
          </div>
        </div>
      ))}
    </div>
  )
}

const SCOPES = [
  { name: 'Invoices', granted: true },
  { name: 'Suppliers', granted: true },
  { name: 'Payroll', granted: false },
]

function AccessVisual() {
  return (
    <div>
      <Card className="flex items-center gap-3.5">
        <Actor kind="person" />
        <CardText>Finance lead</CardText>
      </Card>
      <Connector />
      <Card active className="ml-[8%] flex items-center gap-3.5">
        <Actor kind="agent" />
        <CardText>Agent, on their behalf</CardText>
      </Card>
      <div className="mt-4 ml-[8%] flex flex-wrap gap-2">
        {SCOPES.map(({ name, granted }) => (
          <span
            key={name}
            className={clsx(
              'flex items-center gap-1.5 border px-2.5 py-2 text-[0.88rem] font-semibold',
              granted
                ? 'border-transparent bg-cobalt-500/15 text-ink'
                : 'border-dashed border-ink/55 text-ink/70',
            )}
          >
            <Glyph name={granted ? 'check' : 'cross'} className="h-4 w-4" />
            {name}
          </span>
        ))}
      </div>
    </div>
  )
}

const RUN_STEPS = [
  { text: 'Read the invoice', asks: false },
  { text: 'Found the matching order', asks: false },
  { text: 'Asked the finance lead: the amount differs', asks: true },
  { text: 'Booked it after approval', asks: false },
]

function ConsoleVisual() {
  return (
    <Card>
      <div className="grid gap-4">
        {RUN_STEPS.map(({ text, asks }, i) => (
          <div key={text} className="flex gap-3.5">
            <span
              className={clsx(
                'mt-1 h-3 w-3 shrink-0 border-2',
                asks ? 'border-ink' : 'border-cobalt-500 bg-cobalt-500',
              )}
            />
            <div className="grid flex-1 gap-2">
              <CardText>{text}</CardText>
              <Line className={i % 2 ? 'w-3/5' : 'w-4/5'} />
            </div>
          </div>
        ))}
      </div>
    </Card>
  )
}

const RECORD_ROWS = [
  ['w-4/5', 'w-3/5', 'w-2/3', 'w-1/2'],
  ['w-2/3', 'w-3/4', 'w-1/2', 'w-2/3'],
  ['w-5/6', 'w-1/2', 'w-2/3', 'w-3/5'],
  ['w-3/5', 'w-2/3', 'w-1/2', 'w-1/2'],
]
const AGENT_ROW = 1
const PERSON_CELL = { row: 2, column: 2 }

function RecordsVisual() {
  return (
    <div>
      <Card flush>
        {RECORD_ROWS.map((widths, row) => (
          <div
            key={row}
            className="grid grid-cols-[1.5fr_1fr_1fr_0.8fr] border-b border-ink/15 last:border-b-0"
          >
            {widths.map((width, column) => {
              const byAgent = row === AGENT_ROW
              const byPerson =
                row === PERSON_CELL.row && column === PERSON_CELL.column
              return (
                <div
                  key={column}
                  className={clsx(
                    'border-r border-ink/15 px-3.5 py-5 last:border-r-0',
                    byAgent && 'bg-cobalt-500/15',
                    byPerson && 'ring-2 ring-ink ring-inset',
                  )}
                >
                  <div
                    className={clsx(
                      'h-1.5',
                      width,
                      byAgent || byPerson ? 'bg-ink' : 'bg-ink/15',
                    )}
                  />
                </div>
              )
            })}
          </div>
        ))}
      </Card>
      <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2 font-mono text-[0.7rem] text-ink/70">
        <span className="flex items-center gap-2">
          <span className="h-3 w-3 bg-cobalt-500" />
          filled in by an agent
        </span>
        <span className="flex items-center gap-2">
          <span className="h-3 w-3 border-2 border-ink" />
          corrected by a person
        </span>
      </div>
    </div>
  )
}

const VISUALS: Record<ModuleId, ComponentType> = {
  desk: DeskVisual,
  recall: RecallVisual,
  policy: PolicyVisual,
  access: AccessVisual,
  console: ConsoleVisual,
  records: RecordsVisual,
}

export function ModuleVisual({ id }: { id: ModuleId }) {
  const Visual = VISUALS[id]
  return (
    <div
      aria-hidden="true"
      className="flex min-h-[23rem] flex-col justify-center bg-paper-deep px-4 py-8 sm:px-7"
    >
      <div className="mx-auto w-full max-w-sm">
        <Visual />
      </div>
    </div>
  )
}
