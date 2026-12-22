/**
 * A link to a page on devoptix.nl, tagged so its analytics can tell which spot
 * on this site sent the visitor.
 */
export function devoptixHref(
  path: string,
  { medium, campaign }: { medium: string; campaign: string },
): string {
  const query = new URLSearchParams({
    utm_source: 'routecraft.dev',
    utm_medium: medium,
    utm_campaign: campaign,
  })
  return `https://devoptix.nl/en${path}?${query}`
}
