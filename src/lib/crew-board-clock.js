// The time the crew board's window is read at. Tests pin `now`, so a candidate they pick and the request that follows
// cannot fall on either side of a window boundary (CREW_BOARD_WINDOW_MS).
export const crewBoardClock = { now: () => Date.now() };
