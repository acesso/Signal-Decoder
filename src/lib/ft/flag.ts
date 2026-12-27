// A country's flag emoji from its ISO 3166 alpha-2 code ('' if it isn't one). On its own so the
// prefix table (prefixes.ts) needs nothing else: the bridge's callsign colours bundle it.
export function flagEmoji(countryCode: string): string {
  const cc = countryCode.toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return '';
  return String.fromCodePoint(...[...cc].map(c => 0x1f1e6 + c.charCodeAt(0) - 65));
}
