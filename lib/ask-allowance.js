/**
 * lib/ask-allowance.js
 *
 * One Ask request's allowance reservation (KI-18, owner decision D6; ADR-025).
 *
 * A request reserves one slot before calling the model (lib/store.js reserveAskSlot,
 * atomic, never above the limit). If no usable answer is delivered, the slot is
 * released (releaseAskSlot, atomic, never below zero, on the month that was charged).
 *
 * Idempotency is per request, by construction: the reservation is a one-way state
 * machine and the transition out of 'held' happens synchronously, before any await.
 * So however many cleanup paths run — a failure branch, a catch, a finally — and in
 * whatever order or concurrency, at most ONE release reaches the database, and never
 * after the answer was delivered ('consumed'). A client retry is a new request with
 * its own reservation, so it can never release another request's slot.
 *
 *   held ──consume()──▶ consumed            (answer delivered; final)
 *   held ──release()──▶ releasing ─▶ released | release_failed   (final)
 *   none                                    (bypass, or quota check unavailable)
 */

export function createAskReservation({ userId, reservation, releaseFn, log = () => {} }) {
  const hasSlot = !!(reservation && reservation.allowed && reservation.month);
  let state = hasSlot ? 'held' : 'none';
  let releasePromise = null;

  return {
    get state() { return state; },
    /** Whether a slot was charged to this request at all. */
    get charged() { return hasSlot; },

    /** The answer was delivered: the slot is used. No-op unless held. */
    consume() {
      if (state === 'held') state = 'consumed';
      return state === 'consumed';
    },

    /**
     * Give the slot back because no usable answer was delivered. Safe to call from
     * every cleanup path: only the first call while 'held' touches the database;
     * later and concurrent calls return the same result without a second release.
     * Never throws. Resolves true only when the slot was actually returned.
     */
    release(reason = 'unspecified') {
      if (state !== 'held') return releasePromise || Promise.resolve(false);
      state = 'releasing';
      releasePromise = (async () => {
        try {
          const ok = await releaseFn(userId, reservation.month);
          state = ok ? 'released' : 'release_failed';
          log(`allowance_release ${ok ? 'ok' : 'no_row'} reason=${reason} month=${reservation.month}`);
          return ok;
        } catch (e) {
          state = 'release_failed';
          log(`allowance_release failed reason=${reason} error=${e?.name || 'Error'}`);
          return false;
        }
      })();
      return releasePromise;
    },
  };
}
