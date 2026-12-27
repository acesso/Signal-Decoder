// The web app's call → grid memory and the contacts' colours (doc/plans/callsign-colour/PLAN.md):
// one GridMemory for the page, in this origin's localStorage (none under tests), so a station
// keeps the colour of its place across visits even before it sends its grid again.
import { GridMemory } from './gridMemory';
import { callColor } from '../colors/callColor';

const storage = (() => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
})();

export const callGrids = new GridMemory(storage);
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => { if (e.key === 'callgrid') callGrids.reload(); });
  window.addEventListener('pagehide', () => callGrids.save());
}

/** A contact's colour: from the grid it sent, else the one remembered, else its call area or
 *  country (muted). */
export function contactColor(call: string, grid?: string | null): string {
  return callColor(call, grid || callGrids.get(call));
}
