/**
 * The hairline-rule section heading: a cobalt tick, an optional numeral, a mono
 * uppercase label, and a rule that fills the remaining width.
 */
export function SectionLabel({
  numeral,
  label,
}: {
  numeral?: string
  label: string
}) {
  return (
    <div className="flex items-center gap-4">
      <span aria-hidden="true" className="h-1.5 w-1.5 bg-cobalt-500" />
      {numeral && (
        <span className="font-mono text-[0.65rem] tracking-[0.22em] text-cobalt-500 uppercase tabular-nums">
          {numeral}
        </span>
      )}
      <span className="font-mono text-[0.65rem] tracking-[0.22em] text-ink/55 uppercase">
        {label}
      </span>
      <span className="h-px flex-1 bg-ink/15" />
    </div>
  )
}

/** A {@link SectionLabel} in the page's own container, for full-width pages. */
export function SectionRule(props: { numeral?: string; label: string }) {
  return (
    <div className="relative">
      <div className="container-page">
        <SectionLabel {...props} />
      </div>
    </div>
  )
}
