import type { Tech } from './tech.types';

export const TECH_TREE_ERAS_1_4: Tech[] = [
  // === MILITARY TRACK (8 techs, existing) ===
  { id: 'stone-weapons', name: 'Stone Weapons', track: 'military', cost: 18, prerequisites: [], unlocks: ['Warriors deal +2 damage', 'Reveal Copper resource'], unlocksUnits: ['axeman'], unlocksBuildings: ['bronze-workshop', 'armory', 'tribal_muster_ground'], era: 1, pacing: { band: 'starter', role: 'foundational-military', impact: 1.05, scope: 'military', snowball: 1, urgency: 1.15, situationality: 1, unlockBreadth: 1 } },
  { id: 'archery', name: 'Archery', track: 'military', cost: 55, prerequisites: ['stone-weapons'], unlocks: [], unlocksUnits: ['archer'], era: 1 },
  { id: 'bronze-working', name: 'Bronze Working', track: 'military', cost: 85, prerequisites: ['stone-weapons'], unlocks: ['Reveal Iron resource'], unlocksUnits: ['spearman', 'swordsman'], unlocksBuildings: ['foundry_guild'], era: 2 },
  { id: 'horseback-riding', name: 'Horseback Riding', track: 'military', cost: 50, prerequisites: ['animal-husbandry'], unlocks: [], unlocksUnits: ['horseman', 'beast_handler'], unlocksBuildings: ['stable', 'cavalry-academy'], era: 2 },
  { id: 'fortification', name: 'Fortification', track: 'military', cost: 75, prerequisites: ['bronze-working'], unlocks: [], unlocksUnits: ['pikeman'], unlocksBuildings: ['walls'], era: 3 },
  { id: 'iron-forging', name: 'Iron Forging', track: 'military', cost: 90, prerequisites: ['bronze-working', 'mining-tech'], unlocks: [], unlocksUnits: ['knight'], unlocksBuildings: ['iron-foundry', 'war-academy', 'iron_legion'], era: 3 },
  { id: 'siege-warfare', name: 'Siege Warfare', track: 'military', cost: 170, prerequisites: ['iron-forging', 'engineering'], unlocks: [], unlocksUnits: ['catapult', 'trebuchet', 'ballista'], unlocksBuildings: ['siege-workshop'], era: 4 },
  { id: 'tactics', name: 'Tactics', track: 'military', cost: 130, prerequisites: ['iron-forging'], unlocks: ['Units at full health get +10% combat strength'], unlocksUnits: ['crossbowman', 'war_elephant'], unlocksBuildings: ['praetorian_legion'], era: 4 },

  // === ECONOMY TRACK (9 techs, with Slice 3 late-era scaffolding) ===
  { id: 'gathering', name: 'Gathering', track: 'economy', cost: 20, prerequisites: [], unlocks: ['Foundational economy knowledge', 'Reveal Stone resource'], unlocksBuildings: ['communal_stores'], era: 1, pacing: { band: 'starter', role: 'foundational-economy', impact: 1, scope: 'empire', snowball: 1.1, urgency: 1.05, situationality: 1, unlockBreadth: 1.05 } },
  { id: 'pottery', name: 'Pottery', track: 'economy', cost: 55, prerequisites: ['gathering'], unlocks: ['Foundational ceramics knowledge', 'Reveal Wine resource', 'Reveal Salt resource'], era: 1 },
  { id: 'animal-husbandry', name: 'Animal Husbandry', track: 'economy', cost: 85, prerequisites: ['gathering'], unlocks: ['Reveal Horses resource', 'Reveal Sheep resource'], unlocksBuildings: ['ranch', 'grand_bazaar'], era: 2 },
  { id: 'irrigation', name: 'Irrigation', track: 'economy', cost: 50, prerequisites: ['pottery'], unlocks: ['River farms yield +1 production', 'Reveal Silk resource'], era: 2 },
  { id: 'currency', name: 'Currency', track: 'economy', cost: 75, prerequisites: ['pottery'], unlocks: ['Reveal Incense resource', 'Reveal Gold resource'], unlocksBuildings: ['marketplace'], era: 3 },
  { id: 'mining-tech', name: 'Advanced Mining', track: 'economy', cost: 75, prerequisites: ['animal-husbandry'], unlocks: ['Mines yield +1 production', 'Reveal Gems resource', 'Reveal Silver resource'], era: 3 },
  { id: 'trade-routes', name: 'Trade Routes', track: 'economy', cost: 145, prerequisites: ['currency'], unlocks: ['Enable trade routes between cities', 'Send relief gold to a disaster-struck civilization you have met'], unlocksUnits: ['caravan'], era: 4 },
  { id: 'banking', name: 'Banking', track: 'economy', cost: 235, prerequisites: ['trade-routes', 'mathematics'], unlocks: ['+1 gold per trade route between two coastal cities'], unlocksBuildings: ['bank', 'royal_mint'], era: 4, pacing: { band: 'power-spike', role: 'era4-economy-spike', impact: 1, scope: 'empire', snowball: 1, urgency: 1, situationality: 1, unlockBreadth: 1 } },

  // === SCIENCE TRACK (9 techs, with Slice 3 late-era scaffolding) ===
  { id: 'fire', name: 'Fire', track: 'science', cost: 20, prerequisites: [], unlocks: ['Unlock basic research'], era: 1, pacing: { band: 'starter', role: 'foundational-science', impact: 1, scope: 'empire', snowball: 1.15, urgency: 1.1, situationality: 1, unlockBreadth: 1.1 } },
  { id: 'writing', name: 'Writing', track: 'science', cost: 55, prerequisites: ['fire'], unlocks: [], unlocksBuildings: ['library'], era: 1 },
  { id: 'wheel', name: 'The Wheel', track: 'science', cost: 85, prerequisites: ['fire'], unlocks: ['Foundational mechanics knowledge'], unlocksUnits: ['chariot'], unlocksBuildings: ['caravanserai'], era: 2 },
  { id: 'mathematics', name: 'Mathematics', track: 'science', cost: 50, prerequisites: ['writing'], unlocks: [], unlocksBuildings: ['archive', 'scribes_hall'], era: 2 },
  { id: 'engineering', name: 'Engineering', track: 'science', cost: 90, prerequisites: ['mathematics', 'wheel'], unlocks: [], unlocksBuildings: ['aqueduct', 'forge'], era: 3 },
  { id: 'philosophy', name: 'Philosophy', track: 'science', cost: 75, prerequisites: ['writing'], unlocks: [], unlocksBuildings: ['temple', 'philosophers_circle', 'sacred_council'], era: 3 },
  { id: 'astronomy', name: 'Astronomy', track: 'science', cost: 145, prerequisites: ['mathematics'], unlocks: [], unlocksBuildings: ['observatory'], era: 4 },
  { id: 'medicine', name: 'Medicine', track: 'science', cost: 170, prerequisites: ['philosophy', 'pottery'], unlocks: ['Counts toward city maturity', 'Send medical aid to a plague-struck civilization you have met'], era: 4 },

  // === CIVICS TRACK (8 techs, existing) ===
  { id: 'tribal-council', name: 'Tribal Council', track: 'civics', cost: 19, prerequisites: [], unlocks: ['Basic governance'], era: 1, pacing: { band: 'starter', role: 'foundational-civics', impact: 1, scope: 'empire', snowball: 1, urgency: 1, situationality: 1, unlockBreadth: 1.05 } },
  { id: 'code-of-laws', name: 'Code of Laws', track: 'civics', cost: 55, prerequisites: ['tribal-council'], unlocks: [], unlocksBuildings: ['monument'], era: 1 },
  { id: 'early-empire', name: 'Early Empire', track: 'civics', cost: 50, prerequisites: ['code-of-laws'], unlocks: ['Counts toward city maturity; mature cities claim a wider territory'], era: 2 },
  // #919 MR2 — administration ladder rung 1.
  // - `countsForEraAdvancement: false`: an optional stability side-tech must not change
  //   how many era-2 techs gate era 3 (`getEraAdvancementTechs` / `hasReachedEraThreshold`).
  //   Leaving it counted would slow every game's era-2→3 pace by ~1 tech AND drop a loaded
  //   save that sat at exactly the old threshold from era 3 back to era 2.
  // - Explicit `pacing` block (its era-2 civics peers carry none) because the spec pins it
  //   to the `infrastructure` band; a cost-25 era-2 tech would otherwise resolve to `core`.
  { id: 'magistracy', name: 'Magistracy', track: 'civics', cost: 70, prerequisites: ['code-of-laws'], unlocks: ['Provincial courts reduce unrest from distance and overextension'], unlocksBuildings: ['courthouse'], era: 2, countsForEraAdvancement: false, pacing: { band: 'infrastructure', role: 'stability-civics', impact: 1.05, scope: 'empire', snowball: 1.0, urgency: 1.1, situationality: 1.2, unlockBreadth: 1 } },
  { id: 'state-workforce', name: 'State Workforce', track: 'civics', cost: 50, prerequisites: ['early-empire'], unlocks: [], unlocksBuildings: ['lumbermill', 'quarry-building', 'masonry-works'], era: 2 },
  { id: 'diplomacy-tech', name: 'Diplomacy', track: 'civics', cost: 90, prerequisites: ['early-empire', 'writing'], unlocks: ['Unlock Non-Aggression Pacts'], era: 3 },
  { id: 'civil-service', name: 'Civil Service', track: 'civics', cost: 75, prerequisites: ['state-workforce'], unlocks: ['Military Administration reduces local unrest from war and newly captured cities'], unlocksBuildings: ['forum', 'military-administration'], era: 3 },
  { id: 'drama-poetry', name: 'Drama & Poetry', track: 'civics', cost: 170, prerequisites: ['philosophy', 'code-of-laws'], unlocks: [], unlocksBuildings: ['amphitheater'], era: 4 },
  { id: 'political-philosophy', name: 'Political Philosophy', track: 'civics', cost: 170, prerequisites: ['civil-service', 'philosophy'], unlocks: ['Unlock alliances', 'Unlock Regional Capital national project'], unlocksBuildings: ['regional_capital'], era: 4 },

  // === EXPLORATION TRACK (8 techs, existing) ===
  { id: 'pathfinding', name: 'Pathfinding', track: 'exploration', cost: 17, prerequisites: [], unlocks: ['Scouts get +1 vision'], era: 1, pacing: { band: 'starter', role: 'foundational-exploration', impact: 1, scope: 'military', snowball: 1, urgency: 1.1, situationality: 1, unlockBreadth: 1 } },
  { id: 'cartography', name: 'Cartography', track: 'exploration', cost: 55, prerequisites: ['pathfinding'], unlocks: ['Reveal map edges', 'Reveal Spices resource'], era: 1 },
  { id: 'sailing', name: 'Sailing', track: 'exploration', cost: 80, prerequisites: ['pathfinding'], unlocks: ['Opens naval units: required for galleys, harbors and ocean-going ship hulls'], era: 2 },
  { id: 'celestial-navigation', name: 'Celestial Navigation', track: 'exploration', cost: 55, prerequisites: ['sailing', 'fire'], unlocks: ['Unlocks construction of ocean-going ship hulls'], era: 2 },
  { id: 'road-building', name: 'Road Building', track: 'exploration', cost: 90, prerequisites: ['wheel', 'pathfinding'], unlocks: ['Workers can build roads'], unlocksBuildings: ['road_corps'], era: 3 },
  { id: 'bridge-building', name: 'Bridge Building', track: 'exploration', cost: 75, prerequisites: ['road-building'], unlocks: ['River crossings cost no extra movement'], era: 3 },
  { id: 'harbor-tech', name: 'Harbors', track: 'exploration', cost: 90, prerequisites: ['sailing', 'currency'], unlocks: [], unlocksBuildings: ['harbor'], era: 3 },
  { id: 'exploration-tech', name: 'Exploration', track: 'exploration', cost: 130, prerequisites: ['celestial-navigation'], unlocks: ['All units +1 vision range'], era: 4 },
  { id: 'military-logistics', name: 'Military Logistics', track: 'exploration', cost: 170, prerequisites: ['road-building', 'tactics'], unlocks: ['Roads cost half movement; connected owned roads reduce distance unrest'], era: 4 },

  // === AGRICULTURE TRACK (8 techs, new) ===
  { id: 'foraging', name: 'Foraging', track: 'agriculture', cost: 19, prerequisites: [], unlocks: ['Food storage', 'Reveal Ivory resource', 'Reveal Furs resource'], unlocksUnits: ['expedition'], era: 1 },
  { id: 'domestication', name: 'Domestication', track: 'agriculture', cost: 55, prerequisites: ['foraging'], unlocks: ['Animal pens', 'Reveal Cattle resource'], era: 1 },
  { id: 'crop-rotation', name: 'Crop Rotation', track: 'agriculture', cost: 55, prerequisites: ['domestication', 'irrigation'], unlocks: ['Watermills yield +1 food'], era: 2 },
  { id: 'granary-design', name: 'Granary Design', track: 'agriculture', cost: 85, prerequisites: ['foraging'], unlocks: ['Granary upgrade'], unlocksBuildings: ['granary'], era: 2 },
  { id: 'fertilization', name: 'Fertilization', track: 'agriculture', cost: 75, prerequisites: ['crop-rotation'], unlocks: ['+1 food in river cities'], era: 3 },
  { id: 'livestock-breeding', name: 'Livestock Breeding', track: 'agriculture', cost: 90, prerequisites: ['crop-rotation', 'granary-design'], unlocks: ['Pastures yield +1 food'], era: 3 },
  { id: 'selective-breeding', name: 'Selective Breeding', track: 'agriculture', cost: 145, prerequisites: ['livestock-breeding'], unlocks: ['Camps yield +1 food and +1 gold'], era: 4 },
  { id: 'agricultural-science', name: 'Agricultural Science', track: 'agriculture', cost: 170, prerequisites: ['fertilization', 'livestock-breeding'], unlocks: ['+2 food in cities with a granary'], era: 4 },

  // === MEDICINE TRACK (8 techs, new) ===
  { id: 'herbalism', name: 'Herbalism', track: 'medicine', cost: 19, prerequisites: [], unlocks: ['+1 food per herbalist empire-wide'], era: 1 },
  { id: 'bone-setting', name: 'Bone Setting', track: 'medicine', cost: 55, prerequisites: ['herbalism'], unlocks: ['Battlefield care practices'], era: 1 },
  { id: 'sanitation', name: 'Sanitation', track: 'medicine', cost: 50, prerequisites: ['bone-setting'], unlocks: ['+1 food per 5 population in each city'], era: 2 },
  { id: 'midwifery', name: 'Midwifery', track: 'medicine', cost: 85, prerequisites: ['herbalism'], unlocks: ['+1 food in cities with a granary'], era: 2 },
  { id: 'surgery', name: 'Surgery', track: 'medicine', cost: 90, prerequisites: ['sanitation', 'philosophy'], unlocks: ['+1 food and +1 production in cities with a barracks'], era: 3 },
  { id: 'quarantine', name: 'Quarantine', track: 'medicine', cost: 75, prerequisites: ['sanitation'], unlocks: ['+1 food in coastal cities'], era: 3 },
  { id: 'apothecary', name: 'Apothecary', track: 'medicine', cost: 145, prerequisites: ['surgery'], unlocks: ['+1 food and +1 gold in cities with an herbalist'], era: 4 },
  { id: 'anatomy', name: 'Anatomy', track: 'medicine', cost: 170, prerequisites: ['surgery', 'quarantine'], unlocks: ['+1 food per 4 population in each city'], era: 4 },

  // === PHILOSOPHY TRACK (8 techs, new) ===
  { id: 'oral-tradition', name: 'Oral Tradition', track: 'philosophy', cost: 19, prerequisites: [], unlocks: ['Oral storytelling traditions'], era: 1 },
  { id: 'mythology', name: 'Mythology', track: 'philosophy', cost: 55, prerequisites: ['oral-tradition'], unlocks: ['Early religious practices and myth-making'], era: 1 },
  { id: 'ethics', name: 'Ethics', track: 'philosophy', cost: 55, prerequisites: ['mythology', 'writing'], unlocks: ['+1 gold in cities with a monument'], era: 2 },
  { id: 'rhetoric', name: 'Rhetoric', track: 'philosophy', cost: 85, prerequisites: ['oral-tradition'], unlocks: ['+1 gold in cities with a courthouse'], era: 2 },
  { id: 'logic', name: 'Logic', track: 'philosophy', cost: 90, prerequisites: ['ethics', 'rhetoric'], unlocks: ['+1 production in cities with a monument'], era: 3 },
  { id: 'metaphysics', name: 'Metaphysics', track: 'philosophy', cost: 75, prerequisites: ['ethics'], unlocks: ['+1 science per natural wonder in empire territory'], era: 3 },
  { id: 'humanism', name: 'Humanism', track: 'philosophy', cost: 170, prerequisites: ['logic', 'metaphysics'], unlocks: ['+2 gold in cities with a forum'], era: 4 },
  { id: 'natural-philosophy', name: 'Natural Philosophy', track: 'philosophy', cost: 145, prerequisites: ['logic'], unlocks: ['+1 science in river cities'], era: 4 },

  // === ARTS TRACK (8 techs, new) ===
  { id: 'cave-painting', name: 'Cave Painting', track: 'arts', cost: 19, prerequisites: [], unlocks: ['Early visual art traditions'], era: 1 },
  { id: 'storytelling', name: 'Storytelling', track: 'arts', cost: 55, prerequisites: ['cave-painting'], unlocks: ['Oral culture flourishes'], era: 1 },
  { id: 'pottery-arts', name: 'Pottery Arts', track: 'arts', cost: 55, prerequisites: ['storytelling', 'pottery'], unlocks: ['+1 gold in cities with a granary'], era: 2 },
  { id: 'music', name: 'Music', track: 'arts', cost: 50, prerequisites: ['storytelling'], unlocks: ['+1 gold in cities with a shrine'], era: 2 },
  { id: 'sculpture', name: 'Sculpture', track: 'arts', cost: 70, prerequisites: ['pottery-arts'], unlocks: ['Quarries yield +1 gold'], era: 3 },
  { id: 'drama', name: 'Drama', track: 'arts', cost: 90, prerequisites: ['music', 'pottery-arts'], unlocks: ['+1 gold in cities with a temple'], era: 3 },
  { id: 'theater', name: 'Theater', track: 'arts', cost: 145, prerequisites: ['drama'], unlocks: ['+2 gold in cities with an amphitheater'], era: 4 },
  { id: 'architecture-arts', name: 'Architecture Arts', track: 'arts', cost: 150, prerequisites: ['sculpture', 'drama'], unlocks: ['+1 production and +1 gold in cities containing a wonder'], era: 4 },

  // === MARITIME TRACK (8 techs, new) ===
  { id: 'rafts', name: 'Rafts', track: 'maritime', cost: 19, prerequisites: [], unlocks: ['Basic watercraft traditions'], era: 1 },
  { id: 'fishing', name: 'Fishing', track: 'maritime', cost: 55, prerequisites: ['rafts'], unlocks: [], unlocksBuildings: ['dock'], era: 1 },
  { id: 'galleys', name: 'Galleys', track: 'maritime', cost: 55, prerequisites: ['fishing', 'sailing'], unlocks: [], unlocksUnits: ['galley', 'transport'], era: 2 },
  { id: 'navigation', name: 'Navigation', track: 'maritime', cost: 55, prerequisites: ['galleys', 'celestial-navigation'], unlocks: [], unlocksUnits: ['carrack'], era: 2 },
  { id: 'triremes', name: 'Triremes', track: 'maritime', cost: 90, prerequisites: ['navigation', 'celestial-navigation'], unlocks: [], unlocksUnits: ['trireme', 'galleon'], era: 3 },
  { id: 'harbor-building', name: 'Harbor Building', track: 'maritime', cost: 75, prerequisites: ['galleys'], unlocks: ['+1 production in coastal cities with a dock'], era: 3 },
  { id: 'caravels', name: 'Caravels', track: 'maritime', cost: 170, prerequisites: ['triremes', 'harbor-building'], unlocks: [], unlocksUnits: ['steamship'], era: 4 },
  { id: 'naval-warfare', name: 'Naval Warfare', track: 'maritime', cost: 145, prerequisites: ['triremes'], unlocks: ['Unlocks advanced naval tactics'], era: 4 },

  // === METALLURGY TRACK (8 techs, new) ===
  { id: 'copper-working', name: 'Copper Working', track: 'metallurgy', cost: 19, prerequisites: [], unlocks: ['+1 production in cities with a bronze workshop'], era: 1 },
  { id: 'smelting', name: 'Smelting', track: 'metallurgy', cost: 55, prerequisites: ['copper-working'], unlocks: ['Metalworking traditions'], era: 1 },
  { id: 'bronze-casting', name: 'Bronze Casting', track: 'metallurgy', cost: 55, prerequisites: ['smelting', 'bronze-working'], unlocks: ['+1 production in cities with an armory'], era: 2 },
  { id: 'tool-making', name: 'Tool Making', track: 'metallurgy', cost: 50, prerequisites: ['smelting'], unlocks: ['Lumber camps yield +1 production'], era: 2 },
  { id: 'iron-smelting', name: 'Iron Smelting', track: 'metallurgy', cost: 75, prerequisites: ['bronze-casting'], unlocks: ['+1 production in cities with an iron foundry'], era: 3 },
  { id: 'alloys', name: 'Alloys', track: 'metallurgy', cost: 90, prerequisites: ['bronze-casting', 'tool-making'], unlocks: ['Mines yield +1 gold'], era: 3 },
  { id: 'steel-forging', name: 'Steel Forging', track: 'metallurgy', cost: 170, prerequisites: ['iron-smelting', 'alloys'], unlocks: ['+1 production and +1 gold in cities with a forge'], era: 4 },
  { id: 'armor-craft', name: 'Armor Craft', track: 'metallurgy', cost: 145, prerequisites: ['iron-smelting'], unlocks: ['+1 production in cities with a war academy'], era: 4 },

  // === CONSTRUCTION TRACK (8 techs, new) ===
  { id: 'mud-brick', name: 'Mud Brick', track: 'construction', cost: 19, prerequisites: [], unlocks: ['Early defensive construction'], era: 1 },
  { id: 'thatching', name: 'Thatching', track: 'construction', cost: 50, prerequisites: ['mud-brick'], unlocks: ['Basic shelter-building traditions'], era: 1 },
  { id: 'masonry', name: 'Masonry', track: 'construction', cost: 50, prerequisites: ['thatching'], unlocks: ['Quarries yield +1 production'], era: 2 },
  { id: 'foundations', name: 'Foundations', track: 'construction', cost: 85, prerequisites: ['mud-brick'], unlocks: ['+1 production in cities with a workshop'], era: 2 },
  { id: 'aqueducts', name: 'Aqueducts', track: 'construction', cost: 90, prerequisites: ['masonry', 'engineering'], unlocks: ['+1 food and +1 production in cities with an aqueduct'], era: 3 },
  { id: 'arches', name: 'Arches', track: 'construction', cost: 90, prerequisites: ['masonry', 'foundations'], unlocks: ['+1 production in cities with walls'], era: 3 },
  { id: 'fortresses', name: 'Fortresses', track: 'construction', cost: 145, prerequisites: ['arches'], unlocks: ['Fortified strongpoints doctrine', 'Required with Siege Warfare for Trebuchet'], era: 4 },
  { id: 'city-planning', name: 'City Planning', track: 'construction', cost: 170, prerequisites: ['aqueducts', 'arches'], unlocks: ['+1 food and +1 gold in cities with 5 or more buildings'], era: 4 },

  // === COMMUNICATION TRACK (9 techs, with Slice 3 late-era scaffolding) ===
  { id: 'drums', name: 'Drums', track: 'communication', cost: 19, prerequisites: [], unlocks: ['Signal drums'], era: 1 },
  { id: 'smoke-signals', name: 'Smoke Signals', track: 'communication', cost: 55, prerequisites: ['drums'], unlocks: ['Early warning traditions'], era: 1 },
  { id: 'pictographs', name: 'Pictographs', track: 'communication', cost: 55, prerequisites: ['smoke-signals', 'writing'], unlocks: ['+1 gold in cities with a library'], era: 2 },
  { id: 'messengers', name: 'Messengers', track: 'communication', cost: 50, prerequisites: ['smoke-signals'], unlocks: ['+1 gold in cities with a caravanserai'], era: 2 },
  { id: 'courier-networks', name: 'Courier Networks', track: 'communication', cost: 90, prerequisites: ['messengers', 'pictographs'], unlocks: ['+1 gold per active trade route in cities with a marketplace'], era: 3 },
  { id: 'ciphers', name: 'Ciphers', track: 'communication', cost: 75, prerequisites: ['pictographs'], unlocks: ['+1 gold in cities with a safehouse'], era: 3 },
  { id: 'printing', name: 'Printing', track: 'communication', cost: 145, prerequisites: ['courier-networks'], unlocks: ['Printed media traditions'], unlocksBuildings: ['imperial_archive'], era: 4 },
  { id: 'diplomats', name: 'Diplomats', track: 'communication', cost: 170, prerequisites: ['courier-networks', 'ciphers'], unlocks: ['+1 gold per active trade route in cities with a forum'], era: 4 },

  // === ESPIONAGE TRACK (8 techs — M4a stages 1-2, expanded in later milestones) ===
  // Explicit pacing (band: 'core') on these two: they have era: 1 and 0/1 prerequisites, so
  // the era-1-specific "cost <= 25 -> starter" short-circuit in resolveTechPacingBand would
  // otherwise misclassify them as mandatory-rush starter techs once their cost was corrected
  // downward by the MR13/#481 Part E retune — they are deliberately off the critical path
  // (espionage is optional early), which tests/domain/production/build-pacing.queries.test.ts explicitly guards.
  { id: 'espionage-scouting', name: 'Scouting Networks', track: 'espionage', cost: 20, prerequisites: [], unlocks: ['Recruit spies', 'Passive city surveillance', 'Scout Area mission', 'Monitor Troops mission'], unlocksUnits: ['spy_scout'], unlocksBuildings: ['safehouse'], era: 1,
    pacing: { band: 'core', role: 'optional-early-espionage', impact: 1, scope: 'empire', snowball: 1, urgency: 0.9, situationality: 1.15, unlockBreadth: 1.1 } },
  { id: 'lookouts', name: 'Lookouts', track: 'espionage', cost: 20, prerequisites: ['espionage-scouting'], unlocks: [], unlocksUnits: ['scout_hound'], era: 1,
    pacing: { band: 'core', role: 'optional-early-espionage', impact: 1, scope: 'empire', snowball: 1, urgency: 0.9, situationality: 1.15, unlockBreadth: 1 } },
  { id: 'espionage-informants', name: 'Informant Rings', track: 'espionage', cost: 50, prerequisites: ['espionage-scouting'], unlocks: ['Gather Intel mission', 'Identify Resources mission', 'Monitor Diplomacy mission', 'Second spy slot'], unlocksUnits: ['spy_informant'], era: 2 },
  { id: 'disguise', name: 'Disguise', track: 'espionage', cost: 50, prerequisites: ['lookouts'], unlocks: ['Spy disguise'], era: 2 },
  { id: 'spy-networks', name: 'Spy Networks', track: 'espionage', cost: 90, prerequisites: ['espionage-informants', 'disguise'], unlocks: ['Spy ring'], unlocksUnits: ['spy_agent'], era: 3 },
  { id: 'sabotage', name: 'Sabotage', track: 'espionage', cost: 75, prerequisites: ['espionage-informants'], unlocks: ['Saboteur'], era: 3 },
  { id: 'cryptography', name: 'Cryptography', track: 'espionage', cost: 145, prerequisites: ['spy-networks'], unlocks: ['Cipher bureau'], unlocksUnits: ['spy_operative'], era: 4 },
  { id: 'counter-intelligence', name: 'Counter-Intelligence', track: 'espionage', cost: 170, prerequisites: ['spy-networks', 'sabotage'], unlocks: [], era: 4 },

  // === SPIRITUALITY TRACK (8 techs, new) ===
  { id: 'animism', name: 'Animism', track: 'spirituality', cost: 19, prerequisites: [], unlocks: ['Early spirit-worship traditions'], unlocksBuildings: ['sacred_grove'], era: 1 },
  { id: 'burial-rites', name: 'Burial Rites', track: 'spirituality', cost: 55, prerequisites: ['animism'], unlocks: ['Ancestral burial traditions'], era: 1 },
  { id: 'shamanism', name: 'Shamanism', track: 'spirituality', cost: 55, prerequisites: ['burial-rites', 'tribal-council'], unlocks: ['+1 food in cities with a shrine'], era: 2 },
  { id: 'sacred-sites', name: 'Sacred Sites', track: 'spirituality', cost: 50, prerequisites: ['burial-rites'], unlocks: ['+1 food on worked forest tiles'], era: 2 },
  { id: 'temples', name: 'Temples', track: 'spirituality', cost: 90, prerequisites: ['shamanism', 'sacred-sites'], unlocks: ['+1 food in cities with a temple'], era: 3 },
  { id: 'priesthood', name: 'Priesthood', track: 'spirituality', cost: 75, prerequisites: ['shamanism'], unlocks: ['+1 food and +1 gold in cities with a shrine'], era: 3 },
  { id: 'pilgrimages', name: 'Pilgrimages', track: 'spirituality', cost: 145, prerequisites: ['temples'], unlocks: ['+1 gold per active trade route in cities with a temple'], era: 4 },
  { id: 'theology-tech', name: 'Theology', track: 'spirituality', cost: 170, prerequisites: ['temples', 'priesthood'], unlocks: ['+2 gold in cities with an archive'], era: 4 },
];
