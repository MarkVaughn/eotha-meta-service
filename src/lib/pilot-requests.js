// How many requests each pilot has in flight in this process. A pilot's writes queue on one advisory lock, each holding
// a pool connection while it waits, so without a cap one client could hold the whole pool.
export function pilotRequestLimit(max) {
  const counts = new Map();
  return {
    max,
    count: (pilotId) => counts.get(pilotId) ?? 0,
    // Takes a slot for `pilotId` and returns the function that gives it back (calls after the first do nothing), or
    // null when the pilot already holds `max`.
    acquire(pilotId) {
      const held = counts.get(pilotId) ?? 0;
      if (held >= max) return null;
      counts.set(pilotId, held + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = counts.get(pilotId) - 1;
        if (left) counts.set(pilotId, left);
        else counts.delete(pilotId);
      };
    }
  };
}
