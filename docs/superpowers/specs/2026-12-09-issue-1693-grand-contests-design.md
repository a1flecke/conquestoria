# Grand Contests: a late-game use for gold (#1693)

Status: proposed design, approved in conversation 2026-12-09. Owner: #1693.

## 1. Why

Late in a campaign, gold piles up with nothing worth buying, and that feels pointless. The AI campaign suite shows
the same thing for AI civs: in `lh-late-era-medium` two AIs bank +23k and +37k gold over 60–70 rounds, and every
replay traced at the AI's spending decision found no missed purchase (see the history in
`tests/simulation/long-horizon/known-campaign-gaps.ts`). The cause is in the game, not in the AI:

- **Rush-buy dries up.** Late-era cities finish their queued item from their own production every turn, so
  `completesFromOwnProduction` (correctly) refuses the purchase.
- **Upgrades run out.** Every unit's successor is already obsolete at 300+ completed techs.
- **Fixed prices.** The other things gold buys are priced for the early game: a city-state gift costs 25, reabsorbing
  a breakaway city 200, appeasing a faction 15 per population. Late income is hundreds per round.
- **Science is no outlet.** The hoarding civs have finished almost every tech.

Grand Contests give gold a renewable, exciting, late-game purpose that human and AI players use in exactly the same
way.

**Audience.** Players aged 7–44.
- A 7-year-old must read a contest at a glance: coins go in, the bar fills, a medal comes out.
- Adults get the strategy: when to commit, whether to chase the grand prize, which contest is worth it.
- In hot-seat, two humans racing for the same prize should be a highlight.

## 2. Goals, non-goals, anti-goals

**Goals**
- A late-game player always has something worth spending a large treasury on, through the end of the campaign.
- Contests are exciting (a race, a live leaderboard, a ceremony) and lovable (a trophy on the map, a medal case).
- A small or poorer empire can win medals and the grand prize by committing a large share of what it has.
- AI civs enter through the same legality check and executor as the player. The `gold-hoard` occurrences #1693 owns
  stop reproducing because the AI has a real use for gold, not because a threshold moved.

**Non-goals**
- Changing the economic legacy victory (its stage 2/3 treasury thresholds stay as they are).
- Lifting the rule that Legendary Wonders cannot be rush-bought (`wonders-cannot-be-bought`).
- Converting gold into science, culture or era progress.
- Early- or mid-game contests. Contests are a late-game feature.

**Anti-goals: failure even if it technically works**
- The richest civ wins every contest.
- A contest prize pays gold or science. Gold prizes feed the hoard; science is worthless to the civs that hoard.
- Contest results feed a victory condition, turning victory into a gold auction.
- Inflation, upkeep or any drain that punishes success.
- Spending invented only to dip the treasury. The AI must donate because a prize is worth it to it.
- A contest screen a child cannot read: hidden math, shrinking bars, unexplained refusals.

## 3. The design (decided)

### 3.1 Contests and the roster

- A **contest** is a themed world event, defined statically in a roster. Each definition names:
  - its **entry technology**;
  - its **champion prize**, a grand-prize landmark plus a lasting effect;
  - its three **medal perks**;
  - display copy and art hooks.
- The roster has roughly **8–10 contests**. Their entry technologies are spread across eras 8–13 so contests unlock one
  by one through the late game. Contest names are friendly and concrete.
- **All contests repeat.** Each later running of a contest is an **edition**, numbered: "Festival of Flight, 3rd
  edition".
- **Naming:** the feature is "Grand Contests". "World Fair" is already an existing national project (`world_fair`,
  unlocked by `engineering-exhibition`), so no contest may be named "World Fair" or "World's Fair".

### 3.2 Who may enter

- A civ may donate to a contest only when it has completed the **contest's own entry technology** *and* has reached
  the **shared minimum era**, which applies to every contest. Era 8 is a starting value to tune; see §5.
- Civs below the bar still **see** the contest, its leaderboard and the line "Unlocks with ‹Tech›" (and the era, if
  that is the missing part).
- Minor civs, barbarians, pirates and other world actors never enter.

### 3.3 Calendar

- **One contest is open at a time.**
- **Opening.** A contest opens when at least one living major civ meets its entry bar and no contest is open or in the
  between-contest gap. The leader starts the clock.
- **Which contest opens.** Among the contests at least one civ is eligible for, the one run least recently opens next:
  never-run contests first, then the oldest last edition. Ties go to roster order. This choice is deterministic.
- **Repeat cooldown.** A contest cannot open again until at least about **30 turns** after its last edition closed.
  If no eligible contest is off cooldown, nothing opens. Gold may pile up briefly early in the late game, while only
  one or two contests are unlocked. Without the cooldown, a lone unlocked contest would repeat every 3 turns and its
  prize would last only a few turns.
- **Donation window.** About **10 turns**. A civ that becomes eligible mid-window may join for the turns that remain.
- **Gap.** About **3 turns** after a contest closes before the next may open.
- Window and gap lengths are tuning constants.

### 3.4 Donating

- On any turn of the window, an eligible civ may donate any whole amount of gold it currently has. Gold leaves the
  treasury immediately and is never refunded, whatever the result. That is the point of a gold sink.
- **Wealth**, the denominator, is fixed once per civ per edition when the civ first becomes able to donate:
  - **wealth** = treasury at that moment + max(0, projected net gold per turn at that moment) × turns remaining in
    the window;
  - with a floor of about **10 turns of the civ's gross gold income** (income before maintenance, so it is never
    negative and grows with the era). A civ that empties its vault before a contest opens still needs a real
    donation to score.

  Because wealth never changes during an edition, **a civ's bar only ever goes up**. Counting the treasury alone would
  let a civ empty its vault just before a contest opens, then donate its income and score over 100%.
- **Share** = total donated this edition ÷ wealth.
- **Medals:** bronze, silver and gold at **10%, 25% and 50%** share (starting values).
- The player sees ready-made buttons ("Reach Silver: 340 gold") as well as a custom amount. The AI uses the same
  action.
- **Economic-victory warning (decided).** If a donation would take the civ's treasury below the Golden Trade Empire
  stage-3 treasury threshold (`stage3Treasury`), and the civ currently meets or is pursuing that stage, the donate
  control shows a warning first. The warning is copy from the same legality result as a non-blocking flag, not a
  refusal. The economic victory's rules are unchanged.

### 3.4a Leaderboard timing (decided)

- **Your own bar** updates the moment you donate.
- **Rivals' bars** update once per round, at the end of the round, for everyone at once. The leaderboard every player
  sees shows the standings as of the last round end.
- **The AI** decides from that same round-end snapshot, never from donations made earlier in the current round. The
  AI always takes its turn after the human players and could otherwise outbid them at the last moment. Hot-seat seat
  order gives no edge either.
- The final round of a window is therefore a sealed bid.
- The tie-break "reached that share earlier" is measured in rounds. Two civs that reach it in the same round fall
  through to the next tie-break.

### 3.5 Results

When the window closes:
- Every entrant gets the medal for the highest tier it reached.
- The **champion** is the entrant with the highest share among those with at least bronze.
- **Ties** go, in order, to more raw gold donated, then to whoever reached that share earlier, then to roster civ order
  (deterministic).
- If no entrant reached bronze, there is no champion that edition.

### 3.6 Prizes, and how they fade

- **The champion** gets:
  - a **one-of-a-kind landmark** placed in its capital, labelled with the contest and edition;
  - the contest's **lasting effect**.
- **Each medal** gives that contest's medal perk for that tier (bronze < silver < gold). Medals don't stack across
  tiers: a gold medallist gets the gold perk, not all three.
- **Fade (decided: "fully gone when repeated").** Every prize from an edition (champion effect and medal perks):
  - is at **full strength** until halfway to the contest's next edition;
  - is at **half strength** after that;
  - is **gone** when the next edition of the same contest opens.

  To keep a bonus, you must compete again. This mirrors the national-project full → half → none fade
  (`getNationalProjectMultiplier`). The fade clock starts when the prize is awarded (the edition's close). "Halfway"
  is computed from the calendar's current earliest possible reopening: the repeat cooldown, or later if the rotation
  is longer. If newly unlocked contests lengthen the rotation, the halfway point moves later; a prize never loses
  strength early. The repeat cooldown guarantees every prize lasts at least about 30 turns.
- **The landmark stays on the map as a trophy** after its effect fades. Each new champion gets a fresh landmark, so a
  long game can show several editions' trophies.
- **Allowed prize kinds.** Allowed: food, production, unrest reduction (happiness), city-state relationship, unit
  veterancy for newly trained units, movement or defence bonuses. **Not allowed:** gold, science, legacy-victory
  progress, or anything that scales per city or per route. Strength follows the spirit of the national-project
  ceilings in `.claude/rules/balance-wonders-and-projects.md` (era 7+ empire total ≤ 9; ≤ 2 keys). Champion effects
  may exceed a gold medal perk but stay inside the wonder ceilings.
- **Stacking cap.** One civ may hold prizes from several contests at once. A single resolver sums every active contest
  prize (after fade) per effect key and clamps the total to a per-civ contest cap, about +6 per key. The cap is applied
  separately from wonders and national projects. Winning many contests is rewarded, but bonuses cannot pile up without
  limit.
- **Medal case.** Every medal and championship is recorded permanently in a medal case per civ, shown with the Hall of
  Fame.

### 3.7 AI

- The AI enumerates contests and donates only through the same legality function and executor the player's buttons
  use (`.claude/rules/action-contracts.md`).
- **Spending order each turn:** existing treasury spending first (`applyAIGoldSpending` rush-buys, which keep the
  two-round maintenance reserve and crisis cure reserve), then contests out of what is left above those reserves.
- **Economic-victory reserve (decided).** An AI pursuing the economic legacy path (`ai-legacy-pursuit.ts`) also keeps
  the stage-3 treasury threshold as a reserve it will not donate below. Its wealth denominator is unchanged.
- **What the AI sees:** only the round-end leaderboard snapshot (§3.4a).
- **Target.** The AI picks a target tier from its personality and its spare gold:
  - Trader and diplomatic personalities reach higher; aggressive ones lower.
  - It goes for the champion when it can beat the current leader's share with spare gold; otherwise it aims for the
    highest tier it can afford.
- AI decisions are deterministic and difficulty-invariant: every challenge tier gets the same rule, as rush-buy does.

### 3.8 What players see

- **Announcements:**
  - when a contest opens, to every major civ, eligible or not;
  - "3 turns left";
  - the close, with results.
- **Ceremony:** a human medallist or champion gets a ceremony through the existing big-moment / ceremony queue.
- **Contest panel**, reachable from a HUD badge while a contest is open:
  - one big bar per entrant, with bronze/silver/gold marks;
  - your own share and raw gold;
  - rivals' share and medal tier (civs you have not met show as "Unknown civilization");
  - turns left;
  - the prize list;
  - the donate buttons;
  - for a civ that cannot enter, why not.
- Every refusal is typed and has copy (`.claude/rules/action-contracts.md`, point 4).

## 4. Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **A. A new contest system reusing existing parts:** own state slice; a consumer of the staged-lifecycle engine; one legality function plus executor; prize landmarks via the Legendary Wonder landmark catalog; ceremonies via the big-moment queue; medal case beside the Hall of Fame | Most new code, but each part sits where the project already puts that kind of thing | **Chosen** |
| B. Contests as a kind of world crisis | Crisis records, banners and timers exist, but crises are threats with remedies; medals-by-share, a leaderboard and AI bidding fight that model, and a happy contest in the crisis panel confuses young players | Rejected |
| C. Contests as shared wonder projects funded with gold | Free wonder race, landmark and ceremony, but wonders are one city's production with one winner; medals-by-share and the no-rush-buy wonder rule would need exceptions | Rejected |

The existing **world-race framework** (`world-race-system.ts`: first satellite, interstellar colony) was also
considered and is not reused. A race is a one-shot, first-to-finish national-project milestone that refunds the
losers. Contests are repeating, share-scored gold events. Its presentation patterns may still be borrowed.

Decisions made along the way:
- Medal tiers plus a grand prize, scored by share of wealth, not raw gold.
- Donations that threaten the economic victory warn the player, and an AI pursuing that victory reserves the
  threshold.
- Rivals' standings update once per round; the final round is a sealed bid.
- Each contest has its own entry technology on top of a shared minimum era.
- Prizes are lasting landmarks and perks plus a medal case; no gold, science or victory prizes.
- Contests repeat. Prizes fade full → half → gone at the next edition of the same contest. Landmarks remain as
  trophies.

## 5. Calls made for the builder to check

These were filled in during design and are adjustable without changing what gets built:
- **Era floor.** The shared minimum era is 8 (`engineering-exhibition` is era 8, and the late-era scenario plays from
  era 9).
- **Calendar.** Window ≈ 10 turns, gap ≈ 3 turns, one contest open at a time, least-recently-run opens next.
- **Scoring numbers.** Medal thresholds of 10 / 25 / 50% and a wealth floor of about 50 gold.
- **Champion threshold.** The champion must hold at least bronze.
- **Wealth.** Fixed at first eligibility from treasury + projected positive net income × turns remaining.
- **Landmark placement.** The landmark goes in the winner's **capital**, so the first version needs no city picker. If
  that city is later captured, the landmark stays with the city as history, and the prize effect stays with the civ
  that won it (it is an empire perk). An eliminated civ's effects end.
- **Rival visibility.** Rivals' shares and medals are public to anyone who has met them; raw gold is shown only for
  your own civ.
- **Feature name.** "Grand Contests".
- **Repeat cooldown.** About 30 turns between editions of the same contest, which also sets the minimum time a prize
  lasts (§3.3, §3.6).
- **Wealth floor.** About 10 turns of gross gold income, not a fixed number (§3.4).
- **Stacking cap.** About +6 per effect key across all active contest prizes for one civ (§3.6).
- **Always on.** Contests are on in every game, with no new-game toggle. The new state slice is optional, and a save
  that predates it loads and plays. It may open a contest on its next turn if a civ is eligible, and that is
  intended. The saved game proof in §6 is "loads and plays a turn without error, with an empty contest calendar
  created by the normalizer", not "plays unchanged". Inside the PR sequence, the development flag gates the feature
  until PR 3.

## 6. Constraints the builder must honour

- **Determinism** (`.claude/rules/game-systems.md`): no `Math.random()`; any draw uses `createSimulationRng` with full
  ids; roster and civ iteration in stable order.
- **Saves** (`.claude/rules/save-compatibility.md`): the contest slice is optional and additive, with a tested proof
  that a pre-feature save loads and plays a turn (contests may then begin, see §5 "Always on"), or an ordered
  migration. Set it in `createNewGame` /
  `createHotSeatGame` or prove that absence is identical. Extend `new-game-completeness.test.ts`.
- **Round phases** (`.claude/rules/round-phases.md`): the contest tick is one phase module with one `RoundPhaseId`, one
  `ROUND_PHASES` entry and updated order literals. It runs on the staged-lifecycle engine, not a new loop.
- **Action contract:** one `canDonateToContest` (typed reasons) and one `donateToContest` that re-runs it before
  writing. The panel, AI and any preview consume the same function.
- **Hot-seat** (`.claude/rules/ui-panels.md`): never hard-code `'player'`; use `state.currentPlayer`. Notifications go
  through `deliver(civId, …)` in the domain router (`world-routes` is the likely home).
- **Content honesty:** every prize description must name only effects the code applies, with a positive test for each.
- **Balance:** prize ceilings as §3.6. Add balance tests at each era where a contest unlocks.
- **Performance** (`.claude/rules/performance-budgets.md`): AI contest evaluation is O(civs × open contests) per round;
  cache the per-civ projection as `applyAIGoldSpending` does. Note the cost of the AI campaign suite.
- **UI fit:** the panel and HUD badge must fit the map-first UX shell under way in #1932 (check its status first).
  Dynamic text uses `textContent`; colours pass `sanitizeHexColor`.
- **Spec fidelity:** each gate gets a negative test: era without tech, tech without era, below-bronze champion,
  ineligible donor, donating more than you hold.

## 7. Delivery

A project, shipped as consecutive PRs (`.claude/rules/incremental-mr-completion.md`). Everything player-visible
stays behind a feature flag until the last PR, so no PR ships a dead end.

1. **Core rules and AI**, flagged off: roster, state slice, calendar phase, legality plus executor, scoring and
   results, prize effects with fade, medal case data, AI donation, save-compatibility proof, unit and AI tests.
2. **Player surfaces:** contest panel, HUD badge, donate buttons, announcements, the medallist/champion ceremony,
   the medal case in the Hall of Fame.
3. **Landmarks and launch:** trophy landmarks on the map (extend the landmark catalog or add a contest-trophy entry
   in the same renderer), final copy and art, flag on.
   - **Verification:** run the full nine-scenario AI campaign matrix at the final SHA.
   - **Registry:** delete or re-scope the #1693 `gold-hoard` occurrences by the ratchet's own rule, never by widening a
     budget, and refresh `known-gap-owners.json`.

**Success:**
- A late-era player has a contest to spend on for the rest of the campaign.
- AI civs measurably donate in `lh-late-era-medium`.
- The #1693 `gold-hoard` occurrences no longer reproduce, or any that remain come with a trace showing they are not a
  missed opportunity.
- #1693 can close.

## 8. Left to the builder

- **Roster content:** final names, entry techs, prize effects and numbers, within §3.1 and §3.6.
- **AI scoring:** the exact formula, within §3.7.
- **Module layout and file names.**
- **Landmark visuals:** catalog extension vs a dedicated trophy entry.
- **Wording:** exact copy and notification wording.
