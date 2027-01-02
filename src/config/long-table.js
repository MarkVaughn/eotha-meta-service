// The Long Table (eotha-contracts 1.89.0, README "The Long Table"): the card table of a casino ringworld. Every value to
// tune, the twelve regulars and every text a player reads. The rules are src/lib/long-table-game.js.

export const LONG_TABLE_SIGNS = Object.freeze(['SUN', 'GATE', 'KEY', 'LAMP']); // what a round calls
export const LONG_TABLE_BLANK = 'BLANK'; // matches no sign
export const LONG_TABLE_CARDS_PER_SIGN = 6;
export const LONG_TABLE_BLANKS = 8;
export const LONG_TABLE_HAND_SIZE = 6; // also the number of rounds
export const LONG_TABLE_SEATS = 4; // seat 0 is the pilot

export const LONG_TABLE_MATCH_PTS = 3;
export const LONG_TABLE_CATCH_PTS = 2;
export const LONG_TABLE_WRONG_DOUBT_PEN = 2;

// How often a seat notices a tell that was shown.
export const LONG_TABLE_BASE_TELL_OBSERVE = 0.35;
// The odds of a claim no card left unaccounted for could make true.
export const LONG_TABLE_IMPOSSIBLE_DOUBT = 0.8;
export const LONG_TABLE_FEW_LEFT_DOUBT_BONUS = 0.14; // at most one card of the sign unaccounted for
export const LONG_TABLE_SEEN_TELL_DOUBT_BONUS = 0.05;
export const LONG_TABLE_BLUFF_RANGE = Object.freeze([0.05, 0.9]);
export const LONG_TABLE_DOUBT_RANGE = Object.freeze([0.02, 0.88]);

export const LONG_TABLE_PLAY_TIMEOUT_MS = 20_000;
export const LONG_TABLE_RESPONSE_TIMEOUT_MS = 12_000;
// The time to decide starts after the client has shown the steps: this much for each since the last decision.
export const LONG_TABLE_STEP_MS = 1_500;

export const LONG_TABLE_PRIZE_FIRST_CREDITS = 1000;
export const LONG_TABLE_PRIZE_SECOND_CREDITS = 300;

// The most a second's quirk and class add together, so that no pair is decisive.
export const LONG_TABLE_SECOND_CAPS = Object.freeze({ tell: 0.2, doubtReduce: 0.04, ignoreFalseTell: 1 });

// --- The second ------------------------------------------------------------------------------------------

// By quirk id: these scale with the morale band alone, except `nervous`, which acts at any morale.
export const LONG_TABLE_QUIRK_EFFECTS = Object.freeze({
  Q04: Object.freeze({ tell: 0.12, ignoreFalseTell: 0.4 }), // Cool-Headed
  Q13: Object.freeze({ tell: 0.08, doubtReduce: 0.02 }), // Charming
  Q08: Object.freeze({ nervous: 0.18 }) // Nervous Tell
});
// What a regular's doubt gains when the second flinches.
export const LONG_TABLE_NERVOUS_DOUBT_BONUS = 0.16;

// By class, per rank [NOVICE, ADEPT, MASTER], scaled by the member's effective morale multiplier. A class not listed only
// keeps the pilot company.
export const LONG_TABLE_CLASS_EFFECTS = Object.freeze({
  DIPLOMAT: Object.freeze({ tell: [0.04, 0.06, 0.08], doubtReduce: [0.01, 0.015, 0.02] }),
  COMMS_OFFICER: Object.freeze({ tell: [0.04, 0.07, 0.1], ignoreFalseTell: [0.1, 0.18, 0.25] }),
  SMUGGLER: Object.freeze({ doubtReduce: [0.015, 0.022, 0.03] }),
  DOCTOR: Object.freeze({ tell: [0.03, 0.05, 0.08] }),
  SCIENCE: Object.freeze({ tell: [0.03, 0.05, 0.08] }),
  QUARTERMASTER: Object.freeze({ tell: [0.02, 0.04, 0.06] })
});

// LongTableSecondEffect without its prefix, in the enum's order, with the wording of each.
export const LONG_TABLE_EFFECT_TEXTS = Object.freeze({
  READS_TELLS: "Notices more of the regulars' habits.",
  SKIPS_FALSE_TELLS: 'Sees through empty fidgets.',
  SOFTENS_DOUBTS: 'Makes your claims easier to believe.',
  GIVES_PILOT_AWAY: 'May flinch when you bluff.'
});

export const nervousCue = (name) => `${name} shifts uneasily beside you.`;

// --- The twelve regulars ---------------------------------------------------------------------------------

// `habit`: `bluff` and `doubt` are the base odds of bluffing with no matching card and of doubting a claim; `tell` and
// `falseTell` the odds of showing the tell on a bluff and on a true claim; `kind` names what moves them
// (src/lib/long-table-game.js).
const regular = (id, name, look, habit, tellCue, lines) => Object.freeze({
  id, name, look, tellCue, habit: Object.freeze(habit),
  lines: Object.freeze({
    greeting: lines[0], claim: Object.freeze([lines[1], lines[2]]), yield: lines[3], catch: lines[4], caught: lines[5],
    wrongDoubt: lines[6], close: lines[7]
  })
});

export const LONG_TABLE_REGULARS = Object.freeze([
  regular('R01', 'Kaito Watanabe',
    'A wiry dock-tug pilot in a grease-pressed flight vest who props both elbows on the baize and smiles before looking at his cards.',
    { kind: 'HIGH_BLUFFER', bluff: 0.64, doubt: 0.12, tell: 0.56, falseTell: 0.08 },
    'Kaito spins his brass locker key once around his thumb before laying the plate down.', [
      "New face at the ring? Pull up a chair—nobody here minds a bold story.",
      'Clean match to the Sign, straight off the top of my hand.',
      'Same Sign again. You can flip it if your nerves need the exercise.',
      'Nothing fits this call. Take the quiet turn and keep moving.',
      'Ha! Knew that plate felt light when you slid it out.',
      'Worth a try—a blank looks heavy enough if nobody lifts the corner.',
      'Alright, you had it clean. Chalk two off my side.',
      'Good six rounds, pilot. Same timber, fresh plates tomorrow.'
    ]),
  regular('R02', 'Soraya Haddad',
    'A silver-haired freight factor in a high-collared charcoal coat who stacks her played cards in razor-straight rows.',
    { kind: 'SKEPTIC', bluff: 0.22, doubt: 0.3, tell: 0.52, falseTell: 0.07 },
    'Soraya sets her tea cup down half a finger farther from her sleeve than usual.', [
      'Keep your hands above the rail and your stories short, captain.',
      'The Sign holds. Put three on my tally.',
      'I do not claim what I cannot show. That plate matches.',
      'Dead glass this round. Zero on the slate.',
      'Thought so. Half the deck is blanks and off-signs, friend.',
      'Hmph. Well read—I pushed an empty hand too far and paid for it.',
      'Fair play. I miscounted what remained off-table.',
      'Tidy work. Come back when you can read the room as fast as the board.'
    ]),
  regular('R03', 'Bram Vermeer',
    'A broad-shouldered salvage diver wearing a copper neck-ring and a faded yellow harbor scarf.',
    { kind: 'SUN_BLUFF', bluff: 0.26, doubt: 0.18, tell: 0.58, falseTell: 0.08, sign: 'SUN', boost: 0.48 },
    'Bram hooks his thumb into his yellow scarf and tugs it loose.', [
      'Good light off the star today. Let us see what the plates give us.',
      'That one answers the call—plain as ring noon.',
      'Sun or lantern, I have the plate right here on the felt.',
      'Blank wood on my side. Passing on points this turn.',
      'Not this time! Flip that—nothing under there matches the Sign.',
      'Ah, caught me reaching for daylight with an empty sleeve.',
      'You actually held it! My mistake—take your three.',
      'Fine round, captain. Watch the sunward glare on your way back to the dock.'
    ]),
  regular('R04', 'Inés Delgado',
    'A calm courier navigator with dark braided hair pinned by a brass caliper who barely blinks in Rounds 1–3.',
    { kind: 'LATE_BLUFFER', bluff: 0.18, doubt: 0.2, tell: 0.54, falseTell: 0.07, lateRound: 4, lateBluff: 0.68 },
    'Inés unpins and re-pins her brass hair caliper once behind her ear.', [
      'Six rounds go quick. Save your breath for the last three.',
      'On the mark. Count three for my seat.',
      'Still holding the Sign. Check it if you think my hand ran dry.',
      'No match to show. Folding my hand shut for zero.',
      'Too late in the hand for that story—turn it over.',
      'Fair catch. I waited three rounds to push and picked the wrong seat.',
      'Clean plate. That cost me two—nicely held.',
      'Sharp finish, pilot. Most skippers stop watching once the fourth round turns.'
    ]),
  regular('R05', 'Chinedu Okafor',
    'An impeccably dressed ore broker in a pleated cream tunic who checks the scoreboard after every turn.',
    { kind: 'CHASER', bluff: 0.25, doubt: 0.18, tell: 0.56, falseTell: 0.08, behindBluff: 0.68 },
    'Chinedu taps his gold-nib pen twice against the score rail before sliding his card.', [
      'A clean slate for all four seats. Let us keep the tally lively.',
      'Right on the target. Mark three down.',
      'I never fall behind without a card in reserve—this matches.',
      'Nothing useful in this hand. Zero points and a clean desk.',
      'I read the tally better than that—show the face!',
      'You spotted the stretch. Hard to catch up without reaching.',
      'Well, you had the goods. Two points gone for doubting too fast.',
      'Good company at the rail. Next week the score may swing the other way.'
    ]),
  regular('R06', 'Anja Lindholm',
    'A quiet hullwright in oil-darkened coveralls with steel-rimmed spectacles perched low on her nose.',
    { kind: 'GRUDGE', bluff: 0.44, doubt: 0.14, tell: 0.54, falseTell: 0.07, grudgeDoubt: 0.26 },
    'Anja pushes her spectacles up the bridge of her nose with one knuckle.', [
      'Just sit, play your six, and watch who remembers what.',
      'Matches the ring call. Three points.',
      'That one is honest iron. Doubt me at your own cost.',
      'No Sign here. Zero on the wood.',
      'Remembered how you pushed last round. Flip it.',
      'So it was you who called it. I will keep an eye on your seat.',
      'Hmph. Let my temper jump ahead of the count.',
      'Clean table, no hard feelings after the lamps go down.'
    ]),
  regular('R07', 'Tariq Abboud',
    'A jovial spice merchant in an embroidered vest who loves opening a round before anyone else speaks.',
    { kind: 'FIRST_SEAT_BLUFF', bluff: 0.28, doubt: 0.2, tell: 0.56, falseTell: 0.08, firstBluff: 0.64 },
    'Tariq drums three fingers once on his vest pocket before touching the plate.', [
      "First plate sets the weather! Welcome to the table, captain.",
      'Starting strong—this plate matches the call.',
      'A fresh Sign and a steady hand. Three for me.',
      'Empty air this turn. I take my zero with a smile.',
      'Ah, my friend, you tried to sell copper for brass—turn it!',
      'Busted at the gate! Nobody wins the lead every time.',
      'My eyes played tricks on me! Keep your three, well played.',
      'Six fine rounds! Tell the bartender Tariq sent you for hot tea.'
    ]),
  regular('R08', 'Mei-Lin Zhou',
    'A poised archivist in a slate silk jacket who folds her hands in her lap until everyone else has passed.',
    { kind: 'LAST_CHECK_DOUBT', bluff: 0.42, doubt: 0.14, tell: 0.54, falseTell: 0.07, lastDoubt: 0.22 },
    'Mei-Lin smooths the cuff of her left sleeve flat against the table edge.', [
      'A quiet seat at the end of the turn sees much. Pleased to play.',
      'Verified and true—this matches the Target Sign.',
      'Wait all you like; the face matches the call.',
      'Nothing aligns in this hand. Zero points.',
      'Everyone else let it slide, so someone had to check. Empty.',
      'Well spotted. Even careful clerks get caught out of file.',
      'Two points lost for checking one time too many.',
      'A thoughtful game, captain. Until the next Monday turn.'
    ]),
  regular('R09', 'Deniz Kaya',
    'A keen-eyed customs surveyor in a short wool coat who silently tallies every flipped plate on their fingers.',
    { kind: 'SCARCITY_DOUBT', bluff: 0.38, doubt: 0.15, tell: 0.58, falseTell: 0.08, scarceFlipped: 2, scarceDoubt: 0.28 },
    'Deniz curls their pinky finger inward against their palm before speaking.', [
      'Plates stay honest, even when players do. Watch what flips face up.',
      'Still enough of these in the deck—this one matches.',
      'Check the count if you want. That is a true Sign.',
      'Wrong Sign in hand. Taking zero quietly.',
      'Too many already flipped to buy that claim—turn it over!',
      'You counted faster than I expected. Fair two points to you.',
      'There was still one hiding after all. Two off my score.',
      'Good head for numbers, captain. See you on the next circuit.'
    ]),
  regular('R10', 'Abeni Adeyemo',
    'A warm-voiced botanical shipper in an indigo headscarf who hates keeping unmarked plates in her hand.',
    { kind: 'BLANK_DUMPER', bluff: 0.24, doubt: 0.2, tell: 0.56, falseTell: 0.08, blankBluff: 0.66 },
    'Abeni tilts her chin slightly upward and breathes out through her nose.', [
      'May your hand hold fewer blanks than mine, captain. Let us begin.',
      'True Sign on the felt—three points clear.',
      'No fog in this sleeve. That matches the Sign.',
      'I will leave this one face down for zero.',
      'That sounded like frosted glass hitting wood—flip it!',
      'Guilty! Those blank plates itch in my fingers.',
      'Oh, you really did hold one! My apologies, and minus two for me.',
      'Lovely table today. Enjoy the promenade while you are docked.'
    ]),
  regular('R11', 'Rohan Kulkarni',
    'A brisk turbine engineer in a vest covered with brass gauge pins who plays fast when ahead in confidence.',
    { kind: 'STREAKY', bluff: 0.4, doubt: 0.18, tell: 0.56, falseTell: 0.08, hotBluff: 0.68, coldBluff: 0.18 },
    'Rohan clicks his brass thumb-ring against his knuckle as he sets the card down.', [
      'Keep the pace brisk, captain—six turns fly like track gates.',
      'Right in the groove! Another clean match.',
      'Still running hot—flip it if you dare.',
      'Cooling the drives this turn. Zero on the board.',
      'Felt a misfire on that claim—show the face!',
      'Over-revved on the last stretch. Back to clean throttle.',
      'True plate! I jumped the horn too early.',
      'Good run! Nothing beats a clean finish after long shifts.'
    ]),
  regular('R12', 'Lumi Salonen',
    'A serene ice-hauler in a pale grey wool sweater who barely speaks until the fourth round opens.',
    { kind: 'SLOW_WARMUP', bluff: 0.38, doubt: 0.08, tell: 0.54, falseTell: 0.07, lateRound: 4, lateDoubt: 0.32 },
    'Lumi turns their empty brass mug a quarter-turn clockwise.', [
      'Quiet table, warm lamps. Just how I like it.',
      'It matches. Three points.',
      'Still true. You may look if you wish.',
      'Not this round. Zero.',
      'You grew bold because I stayed quiet early. Blank.',
      'A fair catch. No excuses.',
      'Mistimed. Two points down.',
      'A calm six rounds. Safe lanes when you undock, pilot.'
    ])
]);

export const LONG_TABLE_REGULARS_BY_ID = Object.freeze(Object.fromEntries(LONG_TABLE_REGULARS.map((entry) => [entry.id, entry])));

// --- The house's texts -----------------------------------------------------------------------------------

export const LONG_TABLE_RULES_TEXT = 'Each of the four players gets six cards from a thirty-two-card deck: six Sun, six Gate, six Key, six Lamp, and eight Blank cards. Each of the six rounds names one Target Sign, and on your turn you lay one card face down and either claim it matches that Sign for three points or yield for zero. After any match claim, the other players in turn may accept it or doubt it and flip the card. If a doubted card matches the Target Sign, the claimer keeps three points and the doubter loses two; if it does not match, the claimer scores zero and the doubter scores two. Highest score after six rounds wins 1,000 credits, and second place wins 300 credits, with catches breaking ties. Seats still level share the place: a shared first place splits both prizes, a shared second place splits the second.';

const first = LONG_TABLE_PRIZE_FIRST_CREDITS.toLocaleString('en-US');
const second = LONG_TABLE_PRIZE_SECOND_CREDITS.toLocaleString('en-US');

export const LONG_TABLE_INTRO_LINES = Object.freeze([
  `Table Steward: Pull up an open chair, pilot. Six rounds, thirty-two plates, and nothing put down on the cloth—just your word, your eyes, and a ${first}-credit purse for first or ${second} for second.`,
  `Table Steward: The Long Table opens once a day to any docked captain, no coin asked at the door. Bring one crew hand as your second, read the three regulars sitting this week, and claim up to ${first} credits.`,
  "Table Steward: The Long Table takes no stakes. Nobody here puts coin on the wood, and the cards are the house's own."
]);

export const LONG_TABLE_USED_LINES = Object.freeze([
  'Table Steward: Your hull already took its seat at the Long Table today, pilot. The regulars clear for fresh hands after 00:00 UTC.',
  "Table Steward: One table a day per captain—no exceptions on the house ledger. Come back tomorrow's cycle when the chairs turn over.",
  "Table Steward: You have already played today's six rounds. Take a turn on the promenade or rest your crew until the next UTC day opens."
]);

// {credits} is what was paid, {prize} what the place pays, {place} the place in words.
export const LONG_TABLE_RESULT_LINES = Object.freeze({
  first: Object.freeze([
    'Table Steward: Top of the tally after six rounds, pilot. Clean reads and steady nerve—{credits} credits have cleared to your account.',
    'Table Steward: Nobody at the ring out-read you today. First place is yours, along with the {credits}-credit house purse.',
    "Table Steward: Well played from first plate to last. Your seat takes 1st place and {credits} credits on today's ledger."
  ]),
  second: Object.freeze([
    'Table Steward: Just one step off the lead, captain. Second place pays {credits} credits—enough to cover a clean leave ashore.',
    'Table Steward: Strong six rounds at the table. You finished runner-up behind the leader and earned {credits} credits.',
    'Table Steward: Not first across the line today, though second place still puts {credits} credits on your tally.'
  ]),
  sharedFirst: Object.freeze([
    'Table Steward: First place is shared, pilot, and so is the purse. Your part is {credits} credits, cleared to your account.'
  ]),
  sharedSecond: Object.freeze([
    'Table Steward: Second place is shared, captain. Your part of the runner-up purse is {credits} credits.'
  ]),
  cut: Object.freeze([
    "Table Steward: {place} pays {prize} credits, pilot, but the house is near its limit for your day. {credits} credits go to your account."
  ]),
  nothing: Object.freeze([
    "Table Steward: {place}, pilot, and well earned—but the house has paid you all it may today, so no credits go to your account."
  ]),
  loss: Object.freeze([
    'Table Steward: The regulars held the sharper reads today, pilot. Nothing owed, nothing lost—return tomorrow for another six rounds.',
    'Table Steward: Third or fourth on the final slate pays nothing from the purse. Study those habits and try the trio again next cycle.',
    'Table Steward: Tough draw and tougher company. You leave empty-handed today, though your credit purse stayed untouched.'
  ]),
  left: Object.freeze([
    'Table Steward: Stepping back before the sixth round closes? Your seat is logged as spent for today, with no purse paid.',
    "Table Steward: Understood, pilot—the dock waits for nobody. Leaving mid-hand forfeits today's table and closes your seat until tomorrow.",
    "Table Steward: Plates swept and chair pushed in. Your run ends early with zero credits, and today's seat cannot be re-entered."
  ])
});
