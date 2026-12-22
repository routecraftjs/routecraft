import clsx from 'clsx'

import { Actor, Glyph } from '@/components/convoy/Glyph'

const MODULE_NAMES = [
  'Desk',
  'Recall',
  'Policy',
  'Access',
  'Console',
  'Records',
]

const SYSTEMS = ['Mail', 'CRM', 'ERP', 'Files', 'Calendar']

const TITLE_STYLE = { fontVariationSettings: '"opsz" 72, "SOFT" 50' }

function Entry({
  icon,
  title,
  note,
  className,
}: {
  icon: React.ReactNode
  title: string
  note: string
  className?: string
}) {
  return (
    <div className={clsx('flex items-center gap-3.5 bg-paper p-4', className)}>
      {icon}
      <div>
        <p
          className="font-editorial text-[1.15rem] leading-snug text-ink"
          style={TITLE_STYLE}
        >
          {title}
        </p>
        <p className="text-[0.88rem] leading-normal text-ink/70">{note}</p>
      </div>
    </div>
  )
}

function Exchange() {
  return (
    <div className="flex justify-center py-2 text-ink/55">
      <Glyph name="exchange" className="h-5 w-5" />
    </div>
  )
}

/** Who uses Convoy, what runs inside it, and what it connects to. */
export function ConvoyStack() {
  return (
    <div>
      <div className="grid gap-3.5 sm:grid-cols-2">
        <Entry
          icon={<Actor kind="person" />}
          title="Your people"
          note="in the Convoy web app"
          className="border border-ink/20"
        />
        <Entry
          icon={
            <span className="flex h-9 w-9 shrink-0 items-center justify-center border border-ink text-ink">
              <Glyph name="chat" className="h-[1.1rem] w-[1.1rem]" />
            </span>
          }
          title="Their AI assistant"
          note="Claude, ChatGPT, Copilot or Gemini, over MCP"
          className="border border-ink/20"
        />
      </div>
      <Exchange />
      <div className="bg-cobalt-500 p-5 text-paper sm:p-6">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-3">
          <p className="font-editorial text-[1.6rem]" style={TITLE_STYLE}>
            Convoy
          </p>
          <p className="text-[0.9rem]">fully managed by DevOptix</p>
        </div>
        <Entry
          icon={<Actor kind="agent" />}
          title="Your agents work here"
          note="built, trained and run by DevOptix"
        />
        <ul className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {MODULE_NAMES.map((name) => (
            <li
              key={name}
              className="bg-paper/15 px-3 py-2.5 text-center text-[0.95rem] font-semibold"
            >
              {name}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 bg-ink px-5 py-4 text-paper sm:px-6">
        <p className="font-editorial text-[1.3rem]" style={TITLE_STYLE}>
          Routecraft
        </p>
        <p className="text-[0.9rem] text-paper/75">
          the open source platform underneath
        </p>
      </div>
      <Exchange />
      <div className="flex flex-wrap items-center gap-2.5 border border-ink/20 bg-paper px-5 py-4 sm:px-6">
        <p
          className="mr-2 font-editorial text-[1.15rem] text-ink"
          style={TITLE_STYLE}
        >
          Your systems stay
        </p>
        {SYSTEMS.map((system) => (
          <span
            key={system}
            className="border border-ink/20 px-2.5 py-1 font-mono text-[0.72rem] text-ink/70"
          >
            {system}
          </span>
        ))}
      </div>
    </div>
  )
}
