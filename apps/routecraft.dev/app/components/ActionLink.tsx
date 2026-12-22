import { AppLink } from '@/components/AppLink'

/** The solid cobalt call to action. An absolute href opens in a new tab. */
export function ActionLink({
  href,
  children,
}: {
  href: string
  children: React.ReactNode
}) {
  const isExternal = !href.startsWith('/')
  return (
    <AppLink
      href={href}
      {...(isExternal
        ? { target: '_blank', rel: 'noopener noreferrer' }
        : undefined)}
      className="group inline-flex items-center gap-3 bg-cobalt-500 px-6 py-3 text-paper transition hover:bg-cobalt-600"
    >
      <span className="font-mono text-[0.7rem] tracking-[0.22em] uppercase">
        {children}
      </span>
      <span
        aria-hidden="true"
        className="transition group-hover:translate-x-0.5"
      >
        {isExternal ? '↗' : '→'}
      </span>
    </AppLink>
  )
}
