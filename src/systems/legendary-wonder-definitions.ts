import type { LegendaryWonderDefinition } from '@/core/types';
import { getApprovedM4LegendaryWonderRoster } from '@/systems/approved-legendary-wonder-roster';

export interface LateEraWonderTechRequirement {
  wonderId: string;
  requiredTechs: string[];
}

const LATE_ERA_WONDER_IDS = ['storm-signal-spire', 'manhattan-project', 'internet'] as const;

const LEGENDARY_WONDER_DEFINITIONS_BY_ID: Record<string, LegendaryWonderDefinition> = {
  // Era 1-2 wonders (Dawn Age) — MR11: the opening-era wonder race was missing entirely.
  // One historical anchor (standing-stones) + two fantasy (great-pyramid keeps a mythic
  // framing pre-history, tidemother-colossus is pure fantasy) per the audit's "myth
  // hardens into history" register for early eras.
  'standing-stones': {
    id: 'standing-stones',
    name: 'The Standing Stones',
    era: 1,
    productionCost: 55,
    requiredTechs: ['animism', 'mud-brick'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      { id: 'first-light', type: 'map-discoveries', targetCount: 1, discoveryTypes: ['natural-wonder', 'tribal-village'], description: 'Discover a natural wonder or tribal village.' },
      { id: 'raise-the-circle', type: 'buildings-in-multiple-cities', targetCount: 1, cityScope: 'host-city', minimumBuildingsPerCity: 2, description: 'Develop this city with at least 2 completed buildings.' },
    ],
    reward: {
      summary: '+1 science and +1 food in the host city each turn.',
      cityYieldBonus: { science: 1, food: 1 },
    },
  },
  'great-pyramid': {
    id: 'great-pyramid',
    name: 'Great Pyramid',
    era: 2,
    productionCost: 85,
    requiredTechs: ['masonry', 'burial-rites'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      { id: 'quarry-the-ages', type: 'buildings-in-multiple-cities', targetCount: 2, cityScope: 'empire', minimumBuildingsPerCity: 2, description: 'Develop 2 cities with at least 2 buildings each.' },
      { id: 'tame-the-frontier', type: 'defeat_stronghold', scope: 'near-city', radius: 5, description: 'Destroy a barbarian stronghold near the host city.' },
    ],
    reward: {
      summary: '+2 production in the host city and +1 production empire-wide each turn.',
      cityYieldBonus: { production: 2 },
      civYieldBonus: { production: 1 },
    },
  },
  'tidemother-colossus': {
    id: 'tidemother-colossus',
    name: 'Tidemother Colossus',
    era: 2,
    productionCost: 90,
    requiredTechs: ['fishing', 'sacred-sites'],
    requiredResources: [],
    cityRequirement: 'coastal',
    questSteps: [
      { id: 'first-wake', type: 'trade_route', description: 'Establish a trade route.' },
      { id: 'watch-the-horizon', type: 'map-discoveries', targetCount: 2, discoveryTypes: ['natural-wonder', 'tribal-village'], description: 'Discover 2 remarkable sites.' },
    ],
    reward: {
      summary: '+2 gold in the host city and +1 gold empire-wide each turn.',
      cityYieldBonus: { gold: 2 },
      civYieldBonus: { gold: 1 },
    },
  },
  'oracle-of-delphi': {
    id: 'oracle-of-delphi',
    name: 'Oracle of Delphi',
    era: 3,
    productionCost: 120,
    // MR10: pilgrimages is era 4 — an era-3 wonder must not require an era-4 tech.
    // sacred-sites (era 2) keeps the spiritual theme without the era gap.
    requiredTechs: ['philosophy', 'sacred-sites'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      { id: 'discover-natural-wonder', type: 'discover_wonder', description: 'Discover a natural wonder.' },
      { id: 'complete-pilgrimage-route', type: 'trade_route', description: 'Establish a trade route.' },
    ],
    reward: {
      summary: '+60 research immediately and +1 science in the host city each turn.',
      instantResearch: 60,
      cityYieldBonus: { science: 1 },
    },
  },
  'terracotta-army': {
    id: 'terracotta-army',
    name: 'Terracotta Army',
    era: 3,
    productionCost: 125,
    requiredTechs: ['iron-forging', 'masonry'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'muster-many-roles',
        type: 'field-combat-roles',
        targetUnitCount: 4,
        targetRoleCount: 3,
        description: 'Field 4 combat units across 3 different roles.',
      },
      {
        id: 'earn-surviving-wins',
        type: 'surviving-combat-wins',
        targetCount: 3,
        description: 'Win 3 combats while your victorious unit survives.',
      },
    ],
    reward: {
      summary: 'First trained frontline, ranged, shock, and siege units each era gain +10 experience.',
      tacticalEffects: [{
        kind: 'per-era-role-training-xp',
        roles: ['frontline', 'ranged', 'shock', 'siege'],
        experience: 10,
        maxGrantsPerEra: 4,
        aiValue: 24,
      }],
    },
  },
  'grand-canal': {
    id: 'grand-canal',
    name: 'Grand Canal',
    era: 4,
    productionCost: 150,
    requiredTechs: ['city-planning', 'printing'],
    requiredResources: ['stone'],
    cityRequirement: 'river',
    questSteps: [
      { id: 'connect-two-cities', type: 'trade-routes-established', targetCount: 2, description: 'Establish 2 trade routes.' },
      { id: 'grow-river-city', type: 'buildings-in-multiple-cities', targetCount: 1, cityScope: 'host-city', minimumBuildingsPerCity: 3, description: 'Develop this river city into a major civic center.' },
    ],
    reward: {
      summary: '+2 food and +2 gold in the host city each turn.',
      cityYieldBonus: { food: 2, gold: 2 },
    },
  },
  'sun-spire': {
    id: 'sun-spire',
    name: 'Sun Spire',
    era: 4,
    productionCost: 165,
    requiredTechs: ['architecture-arts', 'theology-tech'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      { id: 'complete-sacred-route', type: 'trade_route', description: 'Establish a trade route.' },
      { id: 'defeat-nearby-stronghold', type: 'defeat_stronghold', scope: 'near-city', radius: 4, description: 'Clear a nearby barbarian stronghold.' },
    ],
    reward: {
      summary: '+2 production and +1 gold in the host city each turn.',
      cityYieldBonus: { production: 2, gold: 1 },
    },
  },
  'world-archive': {
    id: 'world-archive',
    name: 'World Archive',
    era: 4,
    productionCost: 180,
    requiredTechs: ['printing', 'diplomats'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      { id: 'complete-four-communication-techs', type: 'research_count', track: 'communication', targetCount: 4, description: 'Complete 4 more communication technologies.' },
      { id: 'establish-two-trade-links', type: 'trade-routes-established', targetCount: 2, description: 'Maintain 2 active trade routes.' },
    ],
    reward: {
      summary: '+4 science empire-wide each turn.',
      civYieldBonus: { science: 4 },
    },
  },
  'moonwell-gardens': {
    id: 'moonwell-gardens',
    name: 'Moonwell Gardens',
    era: 4,
    productionCost: 175,
    requiredTechs: ['agricultural-science', 'pilgrimages'],
    requiredResources: [],
    cityRequirement: 'river',
    questSteps: [
      { id: 'tend-flourishing-gardens', type: 'buildings-in-multiple-cities', targetCount: 2, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 2 well-built cities to support the gardens.' },
      { id: 'chart-sacred-landscapes', type: 'map-discoveries', targetCount: 2, discoveryTypes: ['natural-wonder'], description: 'Discover 2 natural wonders.' },
    ],
    reward: {
      summary: '+3 food and +1 science in the host city each turn.',
      cityYieldBonus: { food: 3, science: 1 },
    },
  },
  'ironroot-foundry': {
    id: 'ironroot-foundry',
    name: 'Ironroot Foundry',
    era: 4,
    productionCost: 180,
    requiredTechs: ['steel-forging', 'city-planning'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      { id: 'raise-two-industrial-cities', type: 'buildings-in-multiple-cities', targetCount: 2, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 2 industrial cities.' },
      { id: 'break-a-frontier-stronghold', type: 'defeat_stronghold', scope: 'near-city', radius: 4, description: 'Destroy a barbarian stronghold threatening your frontier.' },
    ],
    reward: {
      summary: '+3 production and +1 science in the host city each turn.',
      cityYieldBonus: { production: 3, science: 1 },
    },
  },
  'tidecaller-bastion': {
    id: 'tidecaller-bastion',
    name: 'Tidecaller Bastion',
    era: 4,
    productionCost: 170,
    requiredTechs: ['caravels', 'fortresses'],
    requiredResources: ['stone'],
    cityRequirement: 'coastal',
    questSteps: [
      { id: 'secure-coastal-trade', type: 'trade-routes-established', targetCount: 1, routeRequirement: 'coastal', description: 'Establish a coastal trade route.' },
      { id: 'chart-distant-shores', type: 'map-discoveries', targetCount: 2, discoveryTypes: ['natural-wonder', 'tribal-village'], description: 'Discover 2 natural wonders or distant landmarks.' },
    ],
    reward: {
      summary: '+2 production and +2 gold in the host city each turn.',
      cityYieldBonus: { production: 2, gold: 2 },
    },
  },
  'starvault-observatory': {
    id: 'starvault-observatory',
    name: 'Starvault Observatory',
    era: 4,
    productionCost: 185,
    requiredTechs: ['astronomy', 'natural-philosophy'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      { id: 'trace-two-celestial-sites', type: 'map-discoveries', targetCount: 2, discoveryTypes: ['natural-wonder', 'tribal-village'], description: 'Discover 2 remarkable sites.' },
      { id: 'raise-scholarly-centers', type: 'buildings-in-multiple-cities', targetCount: 2, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 2 scholarly cities.' },
    ],
    reward: {
      summary: '+2 science in the host city and +2 science empire-wide each turn.',
      cityYieldBonus: { science: 2 },
      civYieldBonus: { science: 2 },
    },
  },
  'whispering-exchange': {
    id: 'whispering-exchange',
    name: 'Whispering Exchange',
    era: 4,
    productionCost: 190,
    requiredTechs: ['banking', 'diplomats'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      { id: 'broker-three-routes', type: 'trade-routes-established', targetCount: 3, description: 'Maintain 3 active trade routes.' },
      { id: 'raise-three-merchant-hubs', type: 'buildings-in-multiple-cities', targetCount: 3, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 3 prosperous cities.' },
    ],
    reward: {
      summary: '+4 gold and +1 science empire-wide each turn.',
      civYieldBonus: { gold: 4, science: 1 },
    },
  },
  'hall-of-champions': {
    id: 'hall-of-champions',
    name: 'Hall of Champions',
    era: 4,
    productionCost: 185,
    requiredTechs: ['tactics', 'drama-poetry'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      { id: 'win-a-famous-victory', type: 'defeat_stronghold', scope: 'any', description: 'Break a major enemy stronghold.' },
      { id: 'raise-two-glorious-cities', type: 'buildings-in-multiple-cities', targetCount: 2, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 2 celebrated cities.' },
    ],
    reward: {
      summary: '+2 production and +2 gold empire-wide each turn.',
      civYieldBonus: { production: 2, gold: 2 },
    },
  },
  'gate-of-the-world': {
    id: 'gate-of-the-world',
    name: 'Gate of the World',
    era: 4,
    productionCost: 195,
    requiredTechs: ['exploration-tech', 'diplomats'],
    requiredResources: [],
    cityRequirement: 'coastal',
    questSteps: [
      { id: 'discover-three-far-horizons', type: 'map-discoveries', targetCount: 3, discoveryTypes: ['natural-wonder', 'tribal-village'], description: 'Discover 3 remarkable sites.' },
      { id: 'link-the-seas', type: 'trade-routes-established', targetCount: 2, routeRequirement: 'long-range', minimumRouteDistance: 8, description: 'Maintain 2 active long-range trade routes.' },
    ],
    reward: {
      summary: '+2 gold and +2 science empire-wide each turn.',
      civYieldBonus: { gold: 2, science: 2 },
    },
  },
  'leviathan-drydock': {
    id: 'leviathan-drydock',
    name: 'Leviathan Drydock',
    era: 4,
    productionCost: 200,
    requiredTechs: ['caravels', 'harbor-building'],
    requiredResources: ['stone'],
    cityRequirement: 'coastal',
    questSteps: [
      { id: 'build-two-harbor-cities', type: 'buildings-in-multiple-cities', targetCount: 2, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 2 major port cities.' },
      { id: 'prove-open-sea-command', type: 'trade-routes-established', targetCount: 1, routeRequirement: 'overseas', description: 'Maintain an active overseas trade route.' },
    ],
    reward: {
      summary: '+2 production and +2 gold in the host city each turn.',
      cityYieldBonus: { production: 2, gold: 2 },
    },
  },
  'storm-signal-spire': {
    id: 'storm-signal-spire',
    name: 'Storm-Signal Spire',
    era: 9,
    productionCost: 220,
    // MR10: mass-media/digital-surveillance moved to eras 9/10 — neither is available at
    // the start of era 9 (digital-surveillance can't complete until era 10). Both new gates
    // are era 9, matching the wonder's own era.
    requiredTechs: ['radio-broadcast', 'wireless-telegraph'],
    requiredResources: [],
    cityRequirement: 'coastal',
    questSteps: [
      { id: 'map-four-key-sites', type: 'map-discoveries', targetCount: 4, discoveryTypes: ['natural-wonder', 'tribal-village'], description: 'Discover 4 key sites across the world.' },
      { id: 'build-three-broadcast-centers', type: 'buildings-in-multiple-cities', targetCount: 3, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 3 advanced cities.' },
    ],
    reward: {
      summary: '+3 gold and +2 science empire-wide each turn.',
      civYieldBonus: { gold: 3, science: 2 },
    },
  },
  'manhattan-project': {
    id: 'manhattan-project',
    name: 'Manhattan Project',
    era: 11,
    productionCost: 240,
    // MR10: nuclear-theory dropped as a wonder gate (era 5, mis-pointed). Nuclear
    // Weapons/Nuclear Physics are era 10 — one era of lead race time before era 11.
    requiredTechs: ['nuclear-weapons', 'nuclear-physics'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      { id: 'complete-six-advanced-techs', type: 'research_count', targetCount: 6, description: 'Complete 6 more technologies.' },
      { id: 'raise-three-research-centers', type: 'buildings-in-multiple-cities', targetCount: 3, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 3 research-capable cities.' },
    ],
    reward: {
      summary: '+120 research immediately and +2 science empire-wide each turn.',
      instantResearch: 120,
      civYieldBonus: { science: 2 },
    },
  },
  internet: {
    id: 'internet',
    name: 'Internet',
    era: 12,
    productionCost: 250,
    // MR10: mass-media/global-logistics dropped as wonder gates (era 5, mis-pointed).
    // ARPANET/Satellite Television are era 11 — the race opens late in era 11.
    requiredTechs: ['arpanet', 'satellite-television'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      { id: 'network-three-cities', type: 'buildings-in-multiple-cities', targetCount: 3, cityScope: 'empire', minimumBuildingsPerCity: 3, description: 'Develop 3 connected urban centers.' },
      { id: 'maintain-three-trade-links', type: 'trade-routes-established', targetCount: 3, description: 'Maintain 3 active trade routes.' },
    ],
    reward: {
      summary: '+6 science and +2 gold empire-wide each turn.',
      civYieldBonus: { science: 6, gold: 2 },
    },
  },

  // ERA 5 WONDERS
  'crac-des-chevaliers': {
    id: 'crac-des-chevaliers',
    name: 'Crac des Chevaliers',
    era: 5,
    productionCost: 220,
    requiredTechs: ['fortresses', 'professional-army'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'complete-territorial-forts',
        type: 'fort-completions',
        targetCount: 3,
        distinctCityTerritories: true,
        description: 'Complete 3 Forts in different city territories.',
      },
      {
        id: 'repel-from-fortifications',
        type: 'fortification-repels',
        targetCount: 2,
        tiers: ['fort', 'citadel'],
        description: 'Repel 2 attacks while a friendly unit occupies a Fort or Citadel.',
      },
    ],
    reward: {
      summary: 'Friendly land combat units in your intact Forts heal +5 at turn end. An occupied Citadel gives adjacent non-siege defenders +5% defense.',
      tacticalEffects: [
        { kind: 'fort-occupant-healing', amount: 5, aiValue: 18 },
        {
          kind: 'adjacent-citadel-defense',
          multiplier: 1.05,
          stackingGroup: 'legendary-citadel-defense',
          excludedRoles: ['siege'],
          aiValue: 18,
        },
      ],
    },
  },
  'sistine-vault': {
    id: 'sistine-vault',
    name: 'Sistine Vault',
    era: 5,
    productionCost: 220,
    requiredTechs: ['renaissance-painting', 'monastic-orders'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'arts-techs',
        type: 'research_count',
        track: 'arts',
        targetCount: 4,
        description: 'Complete 4 more arts technologies.',
      },
      {
        id: 'city-depth',
        type: 'buildings-in-multiple-cities',
        targetCount: 3,
        cityScope: 'empire',
        minimumBuildingsPerCity: 3,
        description: 'Develop 3 cities with at least 3 buildings each.',
      },
    ],
    reward: {
      summary: '+3 science and +1 gold empire-wide each turn.',
      civYieldBonus: { science: 3, gold: 1 },
    },
  },
  'codex-eternal': {
    id: 'codex-eternal',
    name: 'Codex Eternal',
    era: 5,
    productionCost: 220,
    requiredTechs: ['printing-press', 'scientific-method'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'science-techs',
        type: 'research_count',
        track: 'science',
        targetCount: 4,
        description: 'Complete 4 more science technologies.',
      },
      {
        id: 'libraries',
        type: 'buildings-in-multiple-cities',
        targetCount: 3,
        cityScope: 'empire',
        minimumBuildingsPerCity: 2,
        description: 'Build at least 2 buildings in 3 separate cities.',
      },
    ],
    reward: {
      summary: '+4 science empire-wide each turn.',
      civYieldBonus: { science: 4 },
    },
  },
  'navigators-compass': {
    id: 'navigators-compass',
    name: "Navigator's Compass",
    era: 5,
    productionCost: 220,
    requiredTechs: ['circumnavigation', 'deep-sea-routes'],
    requiredResources: [],
    cityRequirement: 'coastal',
    questSteps: [
      {
        id: 'foreign-discoveries',
        type: 'map-discoveries',
        targetCount: 3,
        discoveryTypes: ['natural-wonder', 'tribal-village'],
        description: 'Discover 3 natural wonders or tribal villages.',
      },
      {
        id: 'coastal-trade',
        type: 'trade-routes-established',
        targetCount: 2,
        routeRequirement: 'coastal',
        description: 'Establish 2 coastal trade routes.',
      },
    ],
    reward: {
      summary: '+4 gold empire-wide each turn. All newly trained naval units gain +1 movement permanently.',
      civYieldBonus: { gold: 4 },
    },
  },
  'palace-of-the-sun': {
    id: 'palace-of-the-sun',
    name: 'Palace of the Sun',
    era: 6,
    productionCost: 265,
    requiredTechs: ['baroque-music', 'separation-of-powers'],
    requiredResources: ['gold'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'gold-treasury',
        type: 'research_count',
        track: 'economy',
        targetCount: 4,
        description: 'Complete 4 more economy technologies.',
      },
      {
        id: 'grand-cities',
        type: 'buildings-in-multiple-cities',
        targetCount: 3,
        cityScope: 'empire',
        minimumBuildingsPerCity: 5,
        description: 'Develop 3 cities to at least 5 buildings each.',
      },
    ],
    reward: {
      summary: '+5 gold and +1 production empire-wide each turn.',
      civYieldBonus: { gold: 5, production: 1 },
    },
  },
  'iron-arsenal': {
    id: 'iron-arsenal',
    name: 'Iron Arsenal',
    era: 6,
    productionCost: 265,
    requiredTechs: ['precision-casting', 'fortification-engineering'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'military-techs',
        type: 'research_count',
        track: 'military',
        targetCount: 4,
        description: 'Complete 4 more military technologies.',
      },
      {
        id: 'strongholds',
        type: 'defeat_stronghold',
        targetCount: 2,
        description: 'Defeat 2 enemy strongholds or fortified cities.',
      },
    ],
    reward: {
      summary: '+3 production empire-wide each turn. Military production powerhouse.',
      civYieldBonus: { production: 3 },
    },
  },
  'merchant-admiralty': {
    id: 'merchant-admiralty',
    name: 'Merchant Admiralty',
    era: 6,
    productionCost: 265,
    requiredTechs: ['trade-winds', 'frigate-construction'],
    requiredResources: [],
    cityRequirement: 'coastal',
    questSteps: [
      {
        id: 'naval-routes',
        type: 'trade-routes-established',
        targetCount: 3,
        routeRequirement: 'coastal',
        description: 'Establish 3 coastal or overseas trade routes.',
      },
      {
        id: 'maritime-techs',
        type: 'research_count',
        track: 'maritime',
        targetCount: 3,
        description: 'Complete 3 more maritime technologies.',
      },
    ],
    reward: {
      summary: '+6 gold empire-wide each turn. Maritime trading supremacy.',
      civYieldBonus: { gold: 6 },
    },
  },

  // ERA 7 LEGENDARY WONDERS
  'crystal-palace': {
    id: 'crystal-palace',
    name: 'Crystal Palace',
    era: 7,
    productionCost: 285,
    requiredTechs: ['industrialization', 'steel-production'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'industrial-research',
        type: 'research_count',
        track: 'science',
        targetCount: 4,
        description: 'Complete 4 more science technologies.',
      },
      {
        id: 'factories-built',
        type: 'buildings-in-multiple-cities',
        targetCount: 3,
        cityScope: 'empire',
        minimumBuildingsPerCity: 6,
        description: 'Develop 3 cities to at least 6 buildings each.',
      },
    ],
    reward: {
      summary: '+5 production and +1 science empire-wide each turn. Emblem of the industrial age.',
      civYieldBonus: { production: 5, science: 1 },
    },
  },
  'suez-canal': {
    id: 'suez-canal',
    name: 'Suez Canal',
    era: 7,
    productionCost: 290,
    requiredTechs: ['ironclad-warships', 'colonial-railways'],
    requiredResources: [],
    cityRequirement: 'coastal',
    questSteps: [
      {
        id: 'maritime-research',
        type: 'research_count',
        track: 'maritime',
        targetCount: 4,
        description: 'Complete 4 more maritime technologies.',
      },
      {
        id: 'trade-routes-ocean',
        type: 'trade-routes-established',
        targetCount: 4,
        routeRequirement: 'coastal',
        description: 'Establish 4 coastal or overseas trade routes.',
      },
    ],
    reward: {
      summary: '+6 gold empire-wide each turn. The canal that connected two seas.',
      civYieldBonus: { gold: 6 },
    },
  },
  'continental-congress': {
    id: 'continental-congress',
    name: 'Continental Congress',
    era: 7,
    productionCost: 280,
    requiredTechs: ['nationalism', 'popular-press'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'civic-research',
        type: 'research_count',
        track: 'civics',
        targetCount: 4,
        description: 'Complete 4 more civics technologies.',
      },
      {
        id: 'large-empire',
        type: 'buildings-in-multiple-cities',
        targetCount: 4,
        cityScope: 'empire',
        minimumBuildingsPerCity: 4,
        description: 'Develop 4 cities to at least 4 buildings each.',
      },
    ],
    reward: {
      summary: '+4 science and +2 gold empire-wide each turn. A unified voice of enlightened governance.',
      civYieldBonus: { science: 4, gold: 2 },
    },
  },
  'eiffel-tower': {
    id: 'eiffel-tower',
    name: 'Eiffel Tower',
    era: 8,
    productionCost: 295,
    requiredTechs: ['structural-engineering', 'engineering-exhibition'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'engineering-research',
        type: 'research_count',
        track: 'metallurgy',
        targetCount: 4,
        description: 'Complete 4 more metallurgy technologies.',
      },
      {
        id: 'modern-city',
        type: 'buildings-in-multiple-cities',
        targetCount: 2,
        cityScope: 'empire',
        minimumBuildingsPerCity: 8,
        description: 'Develop 2 cities to at least 8 buildings each.',
      },
    ],
    reward: {
      summary: '+5 gold and +1 production empire-wide each turn. A monument to industrial ambition.',
      civYieldBonus: { gold: 5, production: 1 },
    },
  },
  'brooklyn-bridge': {
    id: 'brooklyn-bridge',
    name: 'Brooklyn Bridge',
    era: 8,
    productionCost: 290,
    requiredTechs: ['reinforced-concrete', 'bessemer-steel'],
    requiredResources: ['iron'],
    cityRequirement: 'river',
    questSteps: [
      {
        id: 'construction-research',
        type: 'research_count',
        track: 'construction',
        targetCount: 4,
        description: 'Complete 4 more construction technologies.',
      },
      {
        id: 'trade-network',
        type: 'trade-routes-established',
        targetCount: 3,
        description: 'Establish 3 active trade routes.',
      },
    ],
    reward: {
      summary: '+4 production and +2 food empire-wide each turn. The bridge that united a city and inspired a nation.',
      civYieldBonus: { production: 4, food: 2 },
    },
  },
  'trans-siberian-railway': {
    id: 'trans-siberian-railway',
    name: 'Trans-Siberian Railway',
    era: 8,
    productionCost: 300,
    requiredTechs: ['transcontinental-rail', 'general-mobilization'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'exploration-research',
        type: 'research_count',
        track: 'exploration',
        targetCount: 4,
        description: 'Complete 4 more exploration technologies.',
      },
      {
        id: 'sprawling-empire',
        type: 'buildings-in-multiple-cities',
        targetCount: 5,
        cityScope: 'empire',
        minimumBuildingsPerCity: 4,
        description: 'Develop 5 cities to at least 4 buildings each.',
      },
    ],
    reward: {
      summary: '+6 production empire-wide each turn. The iron spine of a continental empire.',
      civYieldBonus: { production: 6 },
    },
  },

  'panama-canal': {
    id: 'panama-canal',
    name: 'Panama Canal',
    era: 9,
    productionCost: 310,
    requiredTechs: ['transcontinental-rail', 'hydroelectric-power'],
    requiredResources: ['iron'],
    cityRequirement: 'coastal',
    questSteps: [
      {
        id: 'maritime-mastery',
        type: 'trade-routes-established',
        targetCount: 3,
        description: 'Establish 3 active trade routes.',
      },
      {
        id: 'naval-tradition',
        type: 'research_count',
        track: 'maritime',
        targetCount: 3,
        description: 'Complete 3 more maritime technologies.',
      },
    ],
    reward: {
      summary: '+6 gold empire-wide each turn. The canal halves the world.',
      civYieldBonus: { gold: 6 },
    },
  },

  'empire-state-building': {
    id: 'empire-state-building',
    name: 'Empire State Building',
    era: 9,
    productionCost: 315,
    requiredTechs: ['steel-skyscrapers', 'mass-production'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'urban-density',
        type: 'buildings-in-multiple-cities',
        targetCount: 4,
        cityScope: 'empire',
        minimumBuildingsPerCity: 6,
        description: 'Develop 4 cities to at least 6 buildings each.',
      },
      {
        id: 'industrial-era-science',
        type: 'research_count',
        track: 'science',
        targetCount: 3,
        description: 'Complete 3 more science technologies.',
      },
    ],
    reward: {
      summary: '+4 production, +3 gold empire-wide. The city that never sleeps.',
      civYieldBonus: { production: 4, gold: 3 },
    },
  },

  'hoover-dam': {
    id: 'hoover-dam',
    name: 'Hoover Dam',
    era: 9,
    productionCost: 320,
    requiredTechs: ['hydroelectric-power', 'quantum-theory'],
    requiredResources: ['stone'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'infrastructure-push',
        type: 'buildings-in-multiple-cities',
        targetCount: 5,
        cityScope: 'empire',
        minimumBuildingsPerCity: 5,
        description: 'Develop 5 cities to at least 5 buildings each.',
      },
      {
        id: 'engineering-mastery',
        type: 'research_count',
        track: 'construction',
        targetCount: 3,
        description: 'Complete 3 more construction technologies.',
      },
    ],
    reward: {
      summary: '+4 food, +3 production empire-wide. Power tamed from a river.',
      civYieldBonus: { food: 4, production: 3 },
    },
  },
  'united-nations': {
    id: 'united-nations',
    name: 'United Nations',
    era: 10,
    productionCost: 350,
    requiredTechs: ['international-institutions'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'civics-techs',
        type: 'research_count',
        track: 'civics',
        targetCount: 2,
        description: 'Complete 2 more civics technologies.',
      },
      {
        id: 'diplomatic-cities',
        type: 'buildings-in-multiple-cities',
        targetCount: 3,
        cityScope: 'empire',
        minimumBuildingsPerCity: 4,
        description: 'Develop 3 cities into diplomatic centres.',
      },
    ],
    reward: {
      summary: '+5 gold and +1 science empire-wide each turn. First permanent intergovernmental peacekeeping body.',
      // civYieldBonus: gold 5 ≤ 6, science 1 ≤ 6; two keys ✓
      civYieldBonus: { gold: 5, science: 1 },
    },
  },
  'wright-flyer': {
    id: 'wright-flyer',
    name: 'Wright Flyer',
    era: 9,
    productionCost: 330,
    requiredTechs: ['aviation', 'aluminium-smelting'],
    requiredResources: ['iron'],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'aviation-infrastructure',
        type: 'buildings-in-multiple-cities',
        targetCount: 2,
        cityScope: 'empire',
        minimumBuildingsPerCity: 5,
        description: 'Develop 2 cities with aviation infrastructure.',
      },
      {
        id: 'science-breakthrough',
        type: 'research_count',
        track: 'science',
        targetCount: 3,
        description: 'Complete 3 more science technologies.',
      },
    ],
    reward: {
      summary: '+4 science, +2 production empire-wide. The age of flight begins here.',
      // civYieldBonus: each key ≤ 6; science 4 ≤ 6, production 2 ≤ 6; total 2 keys ✓
      civYieldBonus: { science: 4, production: 2 },
    },
  },
  'apollo-program': {
    id: 'apollo-program',
    name: 'Apollo Program',
    era: 11,
    productionCost: 380,
    requiredTechs: ['space-exploration'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'achieve-orbit',
        type: 'research_count',
        track: 'science',
        targetCount: 3,
        description: 'Complete 3 more science technologies to achieve orbital capability.',
      },
      {
        id: 'lunar-landing',
        type: 'buildings-in-multiple-cities',
        targetCount: 2,
        cityScope: 'empire',
        minimumBuildingsPerCity: 5,
        description: 'Develop 2 advanced cities capable of supporting the moon mission.',
      },
    ],
    reward: {
      summary: '+6 science empire-wide each turn. Humanity steps beyond Earth; science is forever changed.',
      // civYieldBonus: single key science 6 ≤ 6 ceiling ✓
      civYieldBonus: { science: 6 },
    },
  },
  norad: {
    id: 'norad',
    name: 'NORAD',
    era: 11,
    productionCost: 380,
    requiredTechs: ['radar-systems', 'rocketry'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      {
        id: 'operate-radar-stations',
        type: 'specific-buildings',
        buildingIds: ['radar_station'],
        cityScope: 'distinct-cities',
        targetCount: 3,
        description: 'Operate Radar Stations in 3 different cities.',
      },
      {
        id: 'complete-interceptions',
        type: 'successful-interceptions',
        targetCount: 3,
        description: 'Complete 3 successful interceptions.',
      },
    ],
    reward: {
      summary: 'North American Aerospace Defense Command (NORAD) coordinates a stronger first response. Your operational Radar + SAM Sites reach radius 3; the first eligible interception each owner turn gets +10% strength.',
      tacticalEffects: [
        { kind: 'aa-radius-extension', providerKind: 'sam-site', radius: 3, aiValue: 18 },
        { kind: 'first-owner-turn-interception-modifier', multiplier: 1.1, stackingGroup: 'norad-first-interception', aiValue: 18 },
      ],
    },
  },
  'open-intelligence-commons': {
    id: 'open-intelligence-commons',
    name: 'Open Intelligence Commons',
    era: 13,
    productionCost: 1960,
    requiredTechs: ['algorithmic-accountability', 'machine-ethics'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      { id: 'safety-institutes', type: 'specific-buildings', buildingIds: ['ai_safety_institute'], cityScope: 'distinct-cities', targetCount: 2, description: 'Build AI Safety Institutes in two different cities.' },
      { id: 'constructive-resolutions', type: 'network-plan-resolutions', definitionIds: ['fabrication-sprint', 'research-mesh', 'logistics-routing'], targetCount: 3, stableOnly: true, description: 'Resolve three Stable constructive specialist plans.' },
    ],
    reward: { summary: '+4 science empire-wide. The first active constructive specialist intent costs zero Load.', civYieldBonus: { science: 4 } },
  },
  'lunar-gateway': {
    id: 'lunar-gateway',
    name: 'Lunar Gateway',
    era: 13,
    productionCost: 1960,
    requiredTechs: ['mars-mission-architecture', 'quantum-networking'],
    requiredResources: [],
    cityRequirement: 'any',
    questSteps: [
      { id: 'gateway-infrastructure', type: 'specific-buildings', buildingIds: ['space_center', 'network_operations_center'], cityScope: 'host-city', description: 'In this city, build a Space Center and Network Operations Center.' },
      { id: 'exploration-resolutions', type: 'network-plan-resolutions', definitionIds: ['survey-grid'], targetCount: 3, stableOnly: true, hostCityOnly: true, description: 'Maintain a Stable constructive exploration plan here for three resolutions.' },
    ],
    reward: { summary: '+3 science and +3 gold empire-wide. Autonomous air units gain +1 vision.', civYieldBonus: { science: 3, gold: 3 } },
  },
};

export const LEGENDARY_WONDER_DEFINITIONS: LegendaryWonderDefinition[] = getApprovedM4LegendaryWonderRoster().map(entry => {
  const definition = LEGENDARY_WONDER_DEFINITIONS_BY_ID[entry.id];
  if (!definition) {
    throw new Error(`Missing legendary wonder definition for approved roster entry ${entry.id}`);
  }
  return definition;
});

export function cloneLegendaryWonderDefinition(definition: LegendaryWonderDefinition): LegendaryWonderDefinition {
  return {
    ...definition,
    requiredTechs: [...definition.requiredTechs],
    requiredResources: [...definition.requiredResources],
    questSteps: definition.questSteps.map(step => ({ ...step })),
    reward: {
      ...definition.reward,
      civYieldBonus: definition.reward.civYieldBonus ? { ...definition.reward.civYieldBonus } : undefined,
      cityYieldBonus: definition.reward.cityYieldBonus ? { ...definition.reward.cityYieldBonus } : undefined,
      tacticalEffects: definition.reward.tacticalEffects?.map(effect => ({
        ...effect,
        ...(effect.kind === 'per-era-role-training-xp' ? { roles: [...effect.roles] } : {}),
        ...(effect.kind === 'adjacent-citadel-defense' ? { excludedRoles: [...effect.excludedRoles] } : {}),
      })),
    },
  };
}

export function getLegendaryWonderDefinitions(): LegendaryWonderDefinition[] {
  return LEGENDARY_WONDER_DEFINITIONS.map(cloneLegendaryWonderDefinition);
}

export function getLegendaryWonderDefinition(wonderId: string): LegendaryWonderDefinition | undefined {
  const definition = LEGENDARY_WONDER_DEFINITIONS_BY_ID[wonderId];
  return definition ? cloneLegendaryWonderDefinition(definition) : undefined;
}

/**
 * #1934: the catalog's own definition, not a copy, for hot read-only paths (quest-step evaluation runs once per step
 * of every seeded project every AI turn; copying the definition there cost more than the evaluation). The caller
 * must never write to it and never keep any part of it in game state; use `getLegendaryWonderDefinition` for that.
 */
export function readLegendaryWonderDefinition(wonderId: string): Readonly<LegendaryWonderDefinition> | undefined {
  return LEGENDARY_WONDER_DEFINITIONS_BY_ID[wonderId];
}

/** #1934: the catalog's own roster, in roster order, under the same read-only terms as `readLegendaryWonderDefinition`. */
export function readLegendaryWonderDefinitions(): readonly Readonly<LegendaryWonderDefinition>[] {
  return LEGENDARY_WONDER_DEFINITIONS;
}

export function getLateEraWonderTechRequirements(): LateEraWonderTechRequirement[] {
  return LATE_ERA_WONDER_IDS.map(wonderId => {
    const definition = getLegendaryWonderDefinition(wonderId);
    if (!definition) {
      throw new Error(`Missing late-era wonder definition for ${wonderId}`);
    }

    return {
      wonderId,
      requiredTechs: [...definition.requiredTechs],
    };
  });
}
