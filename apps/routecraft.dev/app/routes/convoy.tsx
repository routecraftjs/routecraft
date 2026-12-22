import { createFileRoute } from '@tanstack/react-router'

import { ActionLink } from '@/components/ActionLink'
import { AppLink } from '@/components/AppLink'
import { ConvoyStack } from '@/components/convoy/ConvoyStack'
import { HeadStart } from '@/components/convoy/HeadStart'
import { type ModuleId, ModuleVisual } from '@/components/convoy/ModuleVisual'
import { PaperGrain } from '@/components/PaperGrain'
import {
  HEADLINE_ITALIC,
  HEADLINE_SOFT,
  SectionHeading,
} from '@/components/SectionHeading'
import { SectionRule } from '@/components/SectionLabel'
import { devoptixHref } from '@/lib/devoptix'
import { absoluteUrl, canonicalPath } from '@/lib/site'

const title = 'Routecraft Convoy'
const description =
  'Routecraft Convoy is managed Routecraft with the groundwork done: sign-in, memory, approvals and a work system. DevOptix builds and runs your agents.'

const CARD_TITLE = '"opsz" 72, "SOFT" 50'

const GROUNDWORK = [
  {
    title: 'It arrives piece by piece',
    body: 'First sign-in and rights, then memory, approvals, a log and a place to work. Each one turns up just as an agent is about to go live.',
  },
  {
    title: 'Your software was made for people',
    body: 'A ticket system or a wiki expects someone clicking through screens. An agent gets whatever the API happens to allow.',
  },
  {
    title: 'Nothing fits together',
    body: 'Each product has its own users, its own rights and its own log. Connecting them becomes your job.',
  },
  {
    title: 'The agent still knows nothing',
    body: 'After all that building, nobody has taught it how your company works. That was the part you wanted.',
  },
]

const MODULES: Array<{
  id: ModuleId
  name: string
  question: string
  body: string
}> = [
  {
    id: 'desk',
    name: 'Desk',
    question: 'Where does the work happen?',
    body: 'A work system built for agents and people from the start. Agents do the work and people approve it, or people do it and an agent checks it. SLAs are tracked, and customers can follow their own requests.',
  },
  {
    id: 'recall',
    name: 'Recall',
    question: 'What does the company know?',
    body: 'One second brain for the whole company: policies, procedures, documents, tickets and who did what. It is shared across teams, and everyone sees only what they may see.',
  },
  {
    id: 'policy',
    name: 'Policy',
    question: 'What may an agent do, and where may data go?',
    body: 'Limits, approvals and data rules in one place. Some actions go through, some wait for a person, and private data goes only where you allow it.',
  },
  {
    id: 'access',
    name: 'Access',
    question: 'Who is it, and what may they do?',
    body: 'Sign-in with the accounts you already have, and scopes for what each person and each agent may see and do. An agent working for someone never gets more than that person has.',
  },
  {
    id: 'console',
    name: 'Console',
    question: 'What did it do, and why?',
    body: 'Every run step by step, with the reason and what it cost.',
  },
  {
    id: 'records',
    name: 'Records',
    question: 'Where do the shared lists live?',
    body: 'Tables that people and agents keep together, with a record of who changed what.',
  },
]

/**
 * Only products whose own vendor runs the MCP server belong here: the fine
 * print under the list promises it.
 */
const TOOL_GROUPS = [
  {
    label: 'Mail, calendar and files',
    names: [
      'Gmail',
      'Google Drive',
      'Google Calendar',
      'Google Docs',
      'Outlook',
      'SharePoint',
      'OneDrive',
    ],
  },
  {
    label: 'Teamwork',
    names: [
      'Microsoft Teams',
      'Slack',
      'Notion',
      'monday.com',
      'Airtable',
      'Asana',
      'Jira',
      'Confluence',
    ],
  },
  { label: 'Sales and customers', names: ['HubSpot', 'Salesforce'] },
  {
    label: 'Finance and contracts',
    names: ['Moneybird', 'Xero', 'Stripe', 'Docusign'],
  },
  { label: 'Software', names: ['GitHub', 'Linear'] },
]

const TOOL_POINTS = [
  {
    title: 'Sign in as yourself',
    body: "Each person signs in at the vendor with their own account, so the vendor's permissions still apply. A team can share one account where that fits.",
  },
  {
    title: 'Approval in front of a call',
    body: 'Rules decide who may call which tool, person or agent. A call that matters waits until someone approves it.',
  },
  {
    title: 'Every call on record',
    body: 'Each call is recorded with who made it and for whom. Pin the tool definitions, and a vendor cannot change them without you noticing.',
  },
]

const COMPARISON = [
  {
    topic: 'The platform',
    self: 'Routecraft, open source',
    convoy: 'The same Routecraft',
  },
  {
    topic: 'The groundwork',
    self: 'The building blocks are there, your team builds the rest',
    convoy: 'Already in place',
  },
  {
    topic: 'Tools',
    self: 'The MCP gateway is included, your team connects the servers and writes the rules',
    convoy:
      'DevOptix connects the MCP servers you need and sets the rules with you',
  },
  {
    topic: 'Agents, skills and capabilities',
    self: 'You write them',
    convoy: 'DevOptix writes them and trains your agents on your company',
  },
  {
    topic: 'Your first weeks go into',
    self: 'The platform',
    convoy: 'Your agents learning the work of your company',
  },
  {
    topic: 'Hosting, updates and support',
    self: 'Your team, with the docs and the community',
    convoy: 'DevOptix, in an environment for your organisation only',
  },
  {
    topic: 'Cost',
    self: 'Free, plus the time of your engineers',
    convoy: 'A fixed price for the agreed scope, then one monthly fee',
  },
  {
    topic: 'Fits when',
    self: 'You have engineers who want to own the platform',
    convoy:
      'You want agents doing work, and your engineers free for your own product',
  },
]

function ConvoyPage() {
  return (
    <main className="relative w-full bg-paper text-ink">
      <PaperGrain />
      <Hero />
      <SectionRule numeral="I" label="The groundwork" />
      <Groundwork />
      <SectionRule numeral="II" label="What is already there" />
      <Modules />
      <SectionRule numeral="III" label="The MCP gateway" />
      <Tools />
      <SectionRule numeral="IV" label="Two ways to run it" />
      <Comparison />
      <Closing />
    </main>
  )
}

function Hero() {
  return (
    <section className="relative">
      <div className="container-page grid grid-cols-1 items-center gap-x-16 gap-y-14 pt-16 pb-20 lg:grid-cols-2 lg:pt-20 lg:pb-24">
        <div>
          <p className="font-mono text-[0.7rem] tracking-[0.22em] text-cobalt-500 uppercase">
            Routecraft Convoy · by DevOptix
          </p>
          <h1
            className="mt-6 font-editorial text-[clamp(2.6rem,4.4vw,4rem)] leading-[1.02] tracking-[-0.025em] text-ink"
            style={{ fontVariationSettings: HEADLINE_SOFT }}
          >
            Skip the months of groundwork.{' '}
            <span
              className="text-cobalt-500 italic"
              style={{ fontVariationSettings: HEADLINE_ITALIC }}
            >
              We train your agents from day one.
            </span>
          </h1>
          <p className="mt-8 max-w-2xl text-[1.12rem] leading-[1.75] text-ink/75">
            Everyone who builds their own agents ends up building the same
            things around them: sign-in, access rights, memory, approvals, a
            work system and a log. Convoy has them in place, on Routecraft.
            DevOptix builds your agents, writes the skills that teach them your
            company, and runs them for you.
          </p>
          <div className="mt-10 flex flex-wrap items-center gap-x-8 gap-y-4">
            <ActionLink
              href={devoptixHref('/contact-us', {
                medium: 'convoy-hero',
                campaign: 'convoy',
              })}
            >
              Talk to DevOptix
            </ActionLink>
            <AppLink
              href="/docs/introduction/installation"
              className="border-b border-current pb-px font-editorial text-[1.05rem] text-ink italic hover:text-cobalt-500"
            >
              Or run Routecraft yourself
            </AppLink>
          </div>
        </div>
        <ConvoyStack />
      </div>
    </section>
  )
}

function Groundwork() {
  return (
    <section className="container-page pt-12 pb-20 lg:pt-14 lg:pb-24">
      <SectionHeading
        plain="The first agent takes an afternoon."
        accent="What it needs around it takes months."
      >
        Before an agent can do real work, it has to know who is asking, remember
        what was agreed, stop before a payment goes out and show what it did.
        Every team that builds agents finds this out, and each one builds it
        from scratch.
      </SectionHeading>
      <div className="mt-12 grid grid-cols-1 gap-px border border-ink/15 bg-ink/15 sm:grid-cols-2 lg:grid-cols-4">
        {GROUNDWORK.map((card, i) => (
          <article key={card.title} className="bg-paper px-6 py-8">
            <h3
              className="flex items-baseline gap-3 font-editorial text-[1.25rem] leading-tight text-ink"
              style={{ fontVariationSettings: CARD_TITLE }}
            >
              <span
                aria-hidden="true"
                className="text-[1.4rem] text-cobalt-500 italic tabular-nums"
              >
                0{i + 1}
              </span>
              {card.title}
            </h3>
            <p className="mt-3 text-[0.95rem] leading-[1.7] text-ink/70">
              {card.body}
            </p>
          </article>
        ))}
      </div>
      <div className="mt-14">
        <HeadStart />
      </div>
    </section>
  )
}

function Modules() {
  return (
    <section className="container-page pt-12 pb-20 lg:pt-14 lg:pb-24">
      <SectionHeading
        plain="Built for agents,"
        accent="and built as one system."
      >
        We build every module ourselves, on the same platform. One sign-in, one
        set of rules and one log cover all of them, and new modules arrive in
        the same place.
      </SectionHeading>
      <div className="mt-12 grid grid-cols-1 gap-x-6 gap-y-14 md:grid-cols-2 xl:grid-cols-3">
        {MODULES.map((module) => (
          <article key={module.id}>
            <ModuleVisual id={module.id} />
            <div className="border-t border-ink pt-5">
              <p className="font-mono text-[0.7rem] tracking-[0.22em] text-cobalt-500 uppercase">
                {module.name}
              </p>
              <h3
                className="mt-3 font-editorial text-[1.65rem] leading-[1.15] tracking-[-0.01em] text-balance text-ink italic"
                style={{ fontVariationSettings: HEADLINE_ITALIC }}
              >
                {module.question}
              </h3>
              <p className="mt-3 text-[1rem] leading-[1.7] text-ink/70">
                {module.body}
              </p>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

function Tools() {
  return (
    <section className="container-page pt-12 pb-20 lg:pt-14 lg:pb-24">
      <SectionHeading
        plain="Thousands of MCP servers."
        accent="One gateway in front of them."
      >
        Software vendors now publish their own MCP servers, and the public
        registry lists thousands. Most of the tools your agents need already
        exist, so nobody has to build them. The Routecraft MCP gateway puts them
        behind your sign-in, your rules and your log. In Convoy, we connect the
        ones you need.
      </SectionHeading>

      <dl className="mt-12 border-b border-ink/15">
        {TOOL_GROUPS.map((group) => (
          <div
            key={group.label}
            className="grid gap-x-8 gap-y-3 border-t border-ink/15 py-5 md:grid-cols-[14rem_1fr] md:items-baseline"
          >
            <dt className="font-mono text-[0.7rem] tracking-[0.18em] text-ink/60 uppercase">
              {group.label}
            </dt>
            <dd className="flex flex-wrap gap-x-7 gap-y-2">
              {group.names.map((name) => (
                <span
                  key={name}
                  className="font-editorial text-[1.35rem] leading-tight text-ink"
                  style={{ fontVariationSettings: CARD_TITLE }}
                >
                  {name}
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      <p className="mt-6 max-w-3xl text-[1rem] leading-[1.7] text-ink/70">
        And thousands more in the registry. No MCP server for your system? Then
        the connection is a Routecraft capability, written by you or by us.
      </p>

      <div className="mt-12 grid grid-cols-1 gap-px border border-ink/15 bg-ink/15 md:grid-cols-3">
        {TOOL_POINTS.map((point) => (
          <article key={point.title} className="bg-paper px-6 py-8">
            <h3
              className="font-editorial text-[1.25rem] leading-tight text-ink"
              style={{ fontVariationSettings: CARD_TITLE }}
            >
              {point.title}
            </h3>
            <p className="mt-3 text-[0.95rem] leading-[1.7] text-ink/70">
              {point.body}
            </p>
          </article>
        ))}
      </div>

      <div className="mt-8 flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between lg:gap-16">
        <p className="max-w-3xl text-[0.85rem] leading-[1.7] text-ink/60">
          The MCP gateway is part of open source Routecraft. Every product named
          here has an MCP server run by the vendor itself; those are the only
          ones we list. Product names and trademarks belong to their owners.
        </p>
        <AppLink
          href="/docs/advanced/call-an-mcp"
          className="group inline-flex shrink-0 items-center gap-2 font-mono text-[0.7rem] tracking-[0.18em] text-cobalt-500 uppercase hover:text-cobalt-600"
        >
          <span>Read the docs on calling MCP servers</span>
          <span
            aria-hidden="true"
            className="transition group-hover:translate-x-1"
          >
            →
          </span>
        </AppLink>
      </div>
    </section>
  )
}

/**
 * A real table from `md` up. Below that every row stacks under its topic and
 * each cell names its column, so nothing scrolls sideways on a phone.
 */
function Comparison() {
  const cell = 'block px-4 py-3 md:table-cell md:border-t md:px-6 md:py-5'
  const cellLabel =
    'mb-1 block font-mono text-[0.65rem] tracking-[0.18em] uppercase md:hidden'
  return (
    <section className="container-page pt-12 pb-20 lg:pt-14 lg:pb-24">
      <SectionHeading
        plain="The same platform underneath."
        accent="The difference is where you start."
      >
        Routecraft is complete, and it stays free. The Convoy modules are ours,
        and they come managed.
      </SectionHeading>
      <table className="mt-12 block w-full text-left md:table md:table-fixed md:border-collapse">
        <thead className="sr-only md:not-sr-only md:table-header-group">
          <tr className="font-editorial text-[1.4rem] text-ink">
            <td className="w-[25%] border-t border-ink" />
            <th
              scope="col"
              className="border-t border-ink px-6 py-5 font-normal"
            >
              Routecraft, by yourself
            </th>
            <th
              scope="col"
              className="border-t border-cobalt-500 bg-cobalt-500 px-6 py-5 font-normal text-paper"
            >
              Routecraft Convoy
            </th>
          </tr>
        </thead>
        <tbody className="block md:table-row-group">
          {COMPARISON.map((row) => (
            <tr key={row.topic} className="mb-8 block md:mb-0 md:table-row">
              <th
                scope="row"
                className="block border-t border-ink py-3 text-[1rem] font-semibold text-ink md:table-cell md:border-ink/15 md:py-5 md:pr-4 md:align-top"
              >
                {row.topic}
              </th>
              <td
                className={`${cell} text-[1rem] leading-[1.6] text-ink/70 md:border-ink/15 md:align-top`}
              >
                <span aria-hidden="true" className={`${cellLabel} text-ink/55`}>
                  By yourself
                </span>
                {row.self}
              </td>
              <td
                className={`${cell} bg-paper-deep/60 text-[1rem] leading-[1.6] text-ink md:border-ink/15 md:align-top`}
              >
                <span
                  aria-hidden="true"
                  className={`${cellLabel} text-cobalt-500`}
                >
                  Convoy
                </span>
                {row.convoy}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

function Closing() {
  return (
    <section className="relative bg-ink text-paper">
      <div className="container-page grid grid-cols-1 gap-x-16 gap-y-10 py-20 lg:grid-cols-2 lg:items-end lg:py-24">
        <h2
          className="font-editorial text-[clamp(2.4rem,4.4vw,3.9rem)] leading-[1.03] tracking-[-0.025em]"
          style={{ fontVariationSettings: HEADLINE_SOFT }}
        >
          Convoy comes from the people{' '}
          <span
            className="text-(--figure-plate-accent) italic"
            style={{ fontVariationSettings: HEADLINE_ITALIC }}
          >
            who build Routecraft.
          </span>
        </h2>
        <div>
          <p className="max-w-xl text-[1.1rem] leading-[1.75] text-paper/80">
            Convoy is fully managed, and you get it from DevOptix. It starts
            with a 30-minute call about the first job you want an agent to
            learn.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-x-8 gap-y-4">
            <ActionLink
              href={devoptixHref('/contact-us', {
                medium: 'convoy-closing',
                campaign: 'convoy',
              })}
            >
              Talk to DevOptix
            </ActionLink>
            <a
              href={devoptixHref('/convoy', {
                medium: 'convoy-closing',
                campaign: 'convoy',
              })}
              target="_blank"
              rel="noopener noreferrer"
              className="border-b border-current pb-px font-editorial text-[1.05rem] italic hover:text-(--figure-plate-accent)"
            >
              What it does for your business
            </a>
          </div>
        </div>
      </div>
    </section>
  )
}

export const Route = createFileRoute('/convoy')({
  head: () => ({
    meta: [
      { title },
      { name: 'description', content: description },
      { property: 'og:title', content: title },
      { property: 'og:description', content: description },
      { property: 'og:url', content: absoluteUrl(canonicalPath('/convoy')) },
      { name: 'twitter:title', content: title },
      { name: 'twitter:description', content: description },
    ],
    links: [{ rel: 'canonical', href: absoluteUrl(canonicalPath('/convoy')) }],
  }),
  component: ConvoyPage,
})
