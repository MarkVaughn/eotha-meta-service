// Where on a docked station each hiring-board candidate stands (design docked-stations §7.1). Placement is
// presentation only: it never decides whether a candidate can be hired.

// The station's rooms, in eotha-contracts `LocationType` number order (DOCKING_CONCOURSE 1 to OFFICIAL_BUILDING 9). A
// room id is its `LocationType` name without the `LOCATION_TYPE_` prefix.
export const STATION_ROOM_IDS = Object.freeze([
  'DOCKING_CONCOURSE',
  'WORKSHOP_SHIPYARD',
  'MARKETPLACE',
  'MESS_BAR',
  'INN_QUARTERS',
  'INFIRMARY',
  'EXPLORERS_GUILD',
  'ACADEMY_LAB',
  'OFFICIAL_BUILDING'
]);

// The room every dock has, and where a candidate stands when the receipt names no room the service knows.
export const ARRIVAL_ROOM_ID = 'DOCKING_CONCOURSE';

// The most candidates one room holds while another room still has space.
export const CREW_ROOM_SOFT_CAP = 2;

// How likely each class is to be found in each room, before the rooms a dock lacks are dropped: relative weights in
// STATION_ROOM_IDS order, each row summing to 100.
//                                    CONC WORK MRKT MESS INN  INF  GUILD ACAD OFFL
const ROOM_WEIGHT_ROWS = {
  PILOT: [25, 15, 5, 35, 15, 0, 5, 0, 0],
  NAVIGATOR: [10, 5, 5, 15, 10, 0, 45, 10, 0],
  SCIENCE: [5, 5, 5, 10, 5, 10, 20, 40, 0],
  ENGINEER: [10, 50, 5, 15, 5, 0, 0, 15, 0],
  CHEF: [5, 0, 20, 45, 25, 5, 0, 0, 0],
  DOCTOR: [5, 0, 5, 10, 5, 65, 0, 10, 0],
  GUNNER: [10, 20, 5, 30, 5, 10, 0, 20, 0],
  QUARTERMASTER: [15, 5, 35, 10, 25, 0, 0, 0, 10],
  COMMS_OFFICER: [15, 10, 10, 15, 5, 0, 15, 20, 10],
  DIPLOMAT: [5, 0, 10, 10, 20, 0, 0, 5, 50],
  SMUGGLER: [10, 5, 20, 50, 10, 0, 5, 0, 0]
};

/** `{ [crewClass]: { [roomId]: weight } }`, rooms of weight 0 left out. */
export const CREW_ROOM_WEIGHTS = Object.freeze(Object.fromEntries(Object.entries(ROOM_WEIGHT_ROWS).map(([crewClass, row]) => [
  crewClass,
  Object.freeze(Object.fromEntries(STATION_ROOM_IDS.flatMap((room, i) => (row[i] > 0 ? [[room, row[i]]] : []))))
])));

/**
 * What a candidate is doing in `roomId`, for the dialog lane: the tag a crew class gets there, by rank where the room
 * says so, or the room's default.
 */
const PLACEMENT_CONTEXTS = Object.freeze({
  DOCKING_CONCOURSE: { default: 'waiting_berth' },
  WORKSHOP_SHIPYARD: { default: 'haggling_parts', ENGINEER: 'tinkering', GUNNER: 'tinkering' },
  MARKETPLACE: { default: 'shopping', QUARTERMASTER: 'brokering' },
  MESS_BAR: { default: 'drinking', SMUGGLER: 'corner_booth', CHEF: 'cooking' },
  INN_QUARTERS: { default: 'lodging' },
  INFIRMARY: { default: 'patient', DOCTOR: 'practitioner' },
  EXPLORERS_GUILD: { default: 'checking_routes', NAVIGATOR: 'charting', SCIENCE: 'charting' },
  ACADEMY_LAB: { default: 'researching', MASTER: 'instructor', GUNNER: 'drilling' },
  OFFICIAL_BUILDING: { default: 'waiting_clearance', DIPLOMAT: 'attache' }
});

/** The `placementContext` of a `crewClass` candidate of `rank` standing in `roomId`. The class tag wins over the rank's. */
export function placementContext(roomId, crewClass, rank) {
  const contexts = PLACEMENT_CONTEXTS[roomId];
  return contexts[crewClass] ?? contexts[rank] ?? contexts.default;
}
