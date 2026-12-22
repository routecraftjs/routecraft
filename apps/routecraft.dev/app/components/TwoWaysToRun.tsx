import clsx from 'clsx'

import { ActionLink } from '@/components/ActionLink'
import { AppLink } from '@/components/AppLink'
import { Glyph } from '@/components/convoy/Glyph'
import { SectionHeading } from '@/components/SectionHeading'

interface Way {
  kicker: string
  title: string
  body: string
  points: string[]
}

const SELF: Way = {
  kicker: 'Run it yourself',
  title: 'Routecraft',
  body: 'Open source under Apache 2.0, free, and it stays free. Your engineers install it, build on it and own every part of it.',
  points: [
    'On your own infrastructure',
    'Every part of it documented',
    'Help from the community',
  ],
}

const CONVOY: Way = {
  kicker: 'Have it run for you',
  title: 'Routecraft Convoy',
  body: 'The same platform with the groundwork done: sign-in, memory, approvals and a work system made for agents. DevOptix builds your agents on it and runs them.',
  points: [
    'Agents built and trained on your company',
    'Desk, Recall, Policy and more, already in place',
    'One team to call, the people who build Routecraft',
  ],
}

function WayCard({
  way,
  featured = false,
  children,
}: {
  way: Way
  featured?: boolean
  children: React.ReactNode
}) {
  return (
    <article
      className={clsx(
        'flex flex-col items-start border p-6 sm:p-9',
        featured
          ? 'border-cobalt-500 bg-paper'
          : 'border-ink/15 bg-paper-deep/40',
      )}
    >
      <p
        className={clsx(
          'font-mono text-[0.7rem] tracking-[0.22em] uppercase',
          featured ? 'text-cobalt-500' : 'text-ink/55',
        )}
      >
        {way.kicker}
      </p>
      <h3
        className="mt-5 font-editorial text-[2rem] leading-[1.1] tracking-[-0.015em] text-ink"
        style={{ fontVariationSettings: '"opsz" 144, "SOFT" 40' }}
      >
        {way.title}
      </h3>
      <p className="mt-4 max-w-xl text-[1rem] leading-[1.7] text-ink/70">
        {way.body}
      </p>
      <ul className="mt-6 mb-8 w-full">
        {way.points.map((point) => (
          <li
            key={point}
            className="flex items-start gap-3 border-t border-ink/15 py-3 text-[0.98rem] text-ink"
          >
            <Glyph name="check" className="mt-1 h-4 w-4 text-cobalt-500" />
            {point}
          </li>
        ))}
      </ul>
      <div className="mt-auto">{children}</div>
    </article>
  )
}

/** The home page's choice between open source Routecraft and managed Convoy. */
export function TwoWaysToRun() {
  return (
    <section>
      <div className="container-page pt-12 pb-20 lg:pt-14 lg:pb-24">
        <SectionHeading plain="One platform." accent="You run it, or we do.">
          Routecraft is open source, and all of it is yours to run. If you would
          rather have agents at work than build the groundwork, Convoy is the
          managed version.
        </SectionHeading>
        <div className="mt-12 grid grid-cols-1 gap-6 lg:grid-cols-2">
          <WayCard way={SELF}>
            <AppLink
              href="/docs/introduction/installation"
              className="group inline-flex items-center gap-2 py-3 font-editorial text-[1.05rem] text-ink italic hover:text-cobalt-500"
            >
              <span className="border-b border-current pb-px">
                Install Routecraft
              </span>
              <span
                aria-hidden="true"
                className="transition group-hover:translate-x-1"
              >
                →
              </span>
            </AppLink>
          </WayCard>
          <WayCard way={CONVOY} featured>
            <ActionLink href="/convoy">See Convoy</ActionLink>
          </WayCard>
        </div>
      </div>
    </section>
  )
}
