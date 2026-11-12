# PLAN — Ricochet

Source of truth for tasks. Check a box only when its definition of done is met and committed.

## Task 1 — Realistic bot name generator (server.js)
Replace the plain `pickName` behavior for REGULAR bots with a "typed-in by a real (old) person" generator:
- Base stays the curated old-people NAMES list in server.js.
- Random capitalization per name: mostly Capitalized ("Martha"), plenty all-lowercase ("tom"), some ALL CAPS ("EDNA"), rare weird mixed caps ("MaRtha").
- Random suffix/prefix, often nothing:
  - numbers: age-like ("harold72"), short year ("edith52"), random 1-3 digits ("larry42")
  - initial: first letter + surname-ish initial ("MarthM", "BobK")
  - prefixes: "Iam" ("IamBob"), "Mr"/"Mrs" ("MrWalter"), "The" ("TheGerald"), "Old"/"Big" ("BigMike")
  - combos occasionally ("IamBob47")
- Result must pass the existing `isBad` filter and the 14-char limit; unique within the room.
- The 5 fixed-name bots (otis, nancy, jerry, wanda, lucille) keep their exact names as typed (lowercase), so they blend in.

- [x] Done: running the server and reading snapshots shows a realistic mix (not all lowercase), no duplicates in a room, no filtered words.

## Task 2 — Five skilled named bots, roster logic (server.js)
- New bot tier "skilled" for exactly: otis, nancy, jerry, wanda, lucille (lucille best, others slightly below her).
- Their names are reserved: regular generator never outputs them.
- Roster: when a room fills with bots, normal bots are added first, the 5 skilled ones... they must SURVIVE shrinking: when many humans join and few bots are needed, the remaining few bots must be the skilled ones. (Note: `balanceBots` removes last-added bots first, so skilled bots must be inserted FIRST in the players map, normals after.)
- Skilled AI = slightly better than normal bots, NOT crazy:
  - lead/predict targets a bit when chasing
  - modest speed control: brake a little before sharp turns instead of flying out of control
  - slightly faster reaction time than normal bots (still human-ish)
  - fairness limits: never chase a player whose spawn age is under ~3s; back off if someone spawns right next to them; after a kill, cruise for a few seconds; sometimes break off a chase
  - they treat everyone the same: humans, normal bots, and each other
  - skill scales per bot: lucille strongest, then the others

Done: connecting a WebSocket client and watching ~30-60s of snapshots shows skilled bots present, behaving as above, with no visible special treatment in the UI.

## Task 3 — Verify in a real browser
- Start server (`npm start`), open the game, spawn, observe 1-2 minutes.
- Confirm: names look realistic; when bots shrink, skilled ones remain; skilled bots feel slightly smarter but beatable.

Done: user confirms it feels right.

## Not in this plan (later requests)
- General UI changes, gameplay/power-ups, game modes.
