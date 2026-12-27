// The decode table's ↩ (answer this CQ) to the transmit panel: the two are siblings in App, so the
// panel offers its answer here while it can operate (call and grid set), and the table shows the
// button only then. As on the bridge's /ft8, ↩ queues the answer for the next window.
import { createSignal } from 'solid-js';

type Answer = (call: string) => void;
let answer: Answer | null = null;
const [ready, setReady] = createSignal(false);

/** True while a transmit panel can answer (the ↩ buttons show). */
export const answerReady = ready;

/** The transmit panel offers its answer; the returned function withdraws it. */
export function offerAnswer(fn: Answer): () => void {
  answer = fn;
  return () => { if (answer === fn) { answer = null; setReady(false); } };
}
/** The panel says whether it can answer now. */
export const setAnswerReady = (v: boolean): void => { setReady(v && !!answer); };

/** Queue an answer to a station's CQ. */
export function answerCq(call: string): void {
  answer?.(call.toUpperCase());
}
