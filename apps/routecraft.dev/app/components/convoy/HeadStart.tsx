import clsx from 'clsx'

const PARTS = [
  'Sign-in and rights',
  'Memory',
  'Approvals',
  'Work system',
  'Audit trail',
  'Shared lists',
]
const START = 'day one'
const END = 'months later'

function RowLabel({ name, when }: { name: string; when: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <p
        className="font-editorial text-[1.2rem] leading-tight text-ink"
        style={{ fontVariationSettings: '"opsz" 72, "SOFT" 50' }}
      >
        {name}
      </p>
      <p className="font-mono text-[0.72rem] text-ink/60 md:hidden">{when}</p>
    </div>
  )
}

function Trained({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={clsx(
        'flex items-center bg-cobalt-500 px-4 py-4 text-[0.95rem] leading-snug font-semibold text-paper',
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * Two bars: everything a team builds before its agents are trained, against
 * starting on the training at once.
 */
export function HeadStart() {
  return (
    <div className="grid gap-x-6 gap-y-3 md:grid-cols-[10rem_1fr] md:items-center md:gap-y-4">
      <RowLabel name="Build it yourself" when={END} />
      <div className="grid grid-cols-2 gap-1.5 md:grid-cols-[repeat(6,minmax(0,1fr))_minmax(0,1.4fr)]">
        {PARTS.map((part) => (
          <div
            key={part}
            className="flex items-center justify-center border border-dashed border-ink/50 px-2 py-4 text-center text-[0.9rem] leading-snug text-ink/70"
          >
            {part}
          </div>
        ))}
        <Trained className="col-span-2 md:col-span-1">Agents trained</Trained>
      </div>
      <div className="mt-5 md:mt-0">
        <RowLabel name="With Convoy" when={START} />
      </div>
      <Trained>
        Your agents trained on your company, with all of it already in place
      </Trained>
      <div className="hidden justify-between font-mono text-[0.72rem] text-ink/60 md:col-start-2 md:flex">
        <span>{START}</span>
        <span>{END}</span>
      </div>
    </div>
  )
}
