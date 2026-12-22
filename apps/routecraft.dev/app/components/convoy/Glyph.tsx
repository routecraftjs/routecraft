import clsx from 'clsx'

const PATHS = {
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 21c0-4.4 3.6-7 8-7s8 2.6 8 7',
  agent: 'M5 8h14v11H5zM12 8V4M9 13v2M15 13v2M2 13v2M22 13v2',
  chat: 'M4 5h16v11H11l-5 4v-4H4z',
  document: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  cross: 'M6 6l12 12M18 6L6 18',
  clock: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 7.5V12l3 2',
  exchange: 'M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4',
}

export type GlyphName = keyof typeof PATHS

/** A decorative line icon that takes its colour from the text around it. */
export function Glyph({
  name,
  className,
}: {
  name: GlyphName
  className?: string
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={clsx('shrink-0', className)}
    >
      <path d={PATHS[name]} />
    </svg>
  )
}

/** A person (round, outlined) or an agent (square, cobalt) in a Convoy picture. */
export function Actor({ kind }: { kind: 'person' | 'agent' }) {
  return (
    <span
      className={clsx(
        'flex h-9 w-9 shrink-0 items-center justify-center',
        kind === 'agent'
          ? 'bg-cobalt-500 text-paper'
          : 'rounded-full border border-ink text-ink',
      )}
    >
      <Glyph name={kind} className="h-[1.1rem] w-[1.1rem]" />
    </span>
  )
}
