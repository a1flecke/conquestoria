#!/usr/bin/env tsx
/**
 * Build-time script: generate earth/old-world/new-world map data.
 * Run: yarn generate-maps
 * Output: src/domain/world/geo-data/{earth,old-world,new-world}-map.json (bulk tiles + rivers, fetched on demand, #1456)
 *         src/domain/world/{earth,old-world,new-world}-start-anchors.catalog.ts (small, imported eagerly)
 *
 * Fetches Natural Earth 110m GeoJSON on first run and caches it to
 * scripts/data/ne_110m_admin_0_countries.geojson.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { fileURLToPath } from 'url';
import { GEO_LATITUDE_BOUNDS, getPolarRowBand } from '../src/domain/world/geo-latitude.queries';
import type { GeographicMapScript } from '../src/domain/world/geo-map-data.queries';
import { createStartQualityIndex } from '../src/domain/world/start-quality.queries';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');

const NE_URL =
  'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_admin_0_countries.geojson';
const NE_CACHE = path.join(DATA_DIR, 'ne_110m_admin_0_countries.geojson');

// ── Types ──────────────────────────────────────────────────────────────────

type Polygon = [number, number][];  // [lon, lat] pairs
type Feature = { geometry: { type: string; coordinates: unknown } };
type GeoJSON = { features: Feature[] };

interface MountainRange {
  name: string;
  polygon: Polygon;
}

interface GeoTile {
  q: number;
  r: number;
  terrain: string;
  resource: string | null;
}

type HexCoord = { q: number; r: number };
type RiverSegment = { from: HexCoord; to: HexCoord };

interface MapBounds {
  lonMin: number;
  lonMax: number;
  latMin: number;
  latMax: number;
  wrapsHorizontally: boolean;
}

type MapSize = 'small' | 'medium' | 'large';

const MAP_DIMENSIONS: Record<MapSize, { width: number; height: number }> = {
  small:  { width: 30, height: 30 },
  medium: { width: 50, height: 50 },
  large:  { width: 80, height: 80 },
};

// ── Fetch / cache ───────────────────────────────────────────────────────────

async function fetchGeoJSON(): Promise<GeoJSON> {
  if (fs.existsSync(NE_CACHE)) {
    return JSON.parse(fs.readFileSync(NE_CACHE, 'utf8')) as GeoJSON;
  }
  console.log('Fetching Natural Earth GeoJSON…');
  const data = await new Promise<string>((resolve, reject) => {
    https.get(NE_URL, (res) => {
      let body = '';
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(NE_CACHE, data);
  console.log('Cached to', NE_CACHE);
  return JSON.parse(data) as GeoJSON;
}

// ── Geometry helpers ────────────────────────────────────────────────────────

function pointInPolygon(lon: number, lat: number, polygon: Polygon): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0], yi = polygon[i][1];
    const xj = polygon[j][0], yj = polygon[j][1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function distToPolygonBoundary(lon: number, lat: number, polygon: Polygon): number {
  let minDist = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const ax = polygon[j][0], ay = polygon[j][1];
    const bx = polygon[i][0], by = polygon[i][1];
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((lon - ax) * dx + (lat - ay) * dy) / lenSq));
    const cx = ax + t * dx, cy = ay + t * dy;
    const d = Math.sqrt((lon - cx) ** 2 + (lat - cy) ** 2);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

function extractPolygons(geometry: { type: string; coordinates: unknown }): Polygon[] {
  const polys: Polygon[] = [];
  if (geometry.type === 'Polygon') {
    polys.push((geometry.coordinates as [number, number][][])[0] as Polygon);
  } else if (geometry.type === 'MultiPolygon') {
    for (const part of geometry.coordinates as [number, number][][][]) {
      polys.push(part[0] as Polygon);
    }
  }
  return polys;
}

function isLand(lon: number, lat: number, features: Feature[]): boolean {
  for (const feat of features) {
    for (const poly of extractPolygons(feat.geometry)) {
      if (pointInPolygon(lon, lat, poly)) return true;
    }
  }
  return false;
}

// ── Hex ↔ lat/lon ───────────────────────────────────────────────────────────

function hexToLatLon(
  q: number,
  r: number,
  width: number,
  height: number,
  bounds: MapBounds,
): { lon: number; lat: number } {
  const lon = bounds.lonMin + (q + 0.5) / width * (bounds.lonMax - bounds.lonMin);
  const lat = bounds.latMax - (r + 0.5) / height * (bounds.latMax - bounds.latMin);
  return { lon, lat };
}

// ── Terrain assignment ───────────────────────────────────────────────────────

/**
 * Dry belts where land is desert. Everything else follows latitude: rainforest near the equator, savanna (grassland
 * and plains) in the outer tropics, temperate land, boreal forest, tundra and snow. Before this, any inland tile
 * within 30 degrees of the equator was desert, so the Amazon, the Congo and West Africa were deserts.
 */
const DESERT_BELTS: ReadonlyArray<{ lonMin: number; lonMax: number; latMin: number; latMax: number }> = [
  { lonMin: -17, lonMax: 35, latMin: 16, latMax: 29 },    // Sahara (the Mediterranean shore and Nile delta are not)
  { lonMin: 35, lonMax: 60, latMin: 14, latMax: 32 },     // Arabian peninsula
  { lonMin: 50, lonMax: 62, latMin: 27, latMax: 36 },     // Iranian plateau
  { lonMin: 69, lonMax: 74, latMin: 24, latMax: 29 },     // Thar (the Indus valley is not)
  { lonMin: 75, lonMax: 115, latMin: 37, latMax: 46 },    // Taklamakan and Gobi
  { lonMin: 12, lonMax: 26, latMin: -28, latMax: -18 },   // Kalahari and Namib
  { lonMin: 118, lonMax: 142, latMin: -32, latMax: -20 }, // Australian interior
  { lonMin: -72, lonMax: -68, latMin: -27, latMax: -18 }, // Atacama
  { lonMin: -117, lonMax: -104, latMin: 26, latMax: 36 }, // Sonoran and Mojave
];

function assignTerrain(
  lon: number,
  lat: number,
  landFlag: boolean,
  waterTouchesLand: boolean,
  mountainRanges: MountainRange[],
  q: number,
  r: number,
): string {
  // Water next to land is shallow coast; open water is ocean. Land is never `coast` (which the game treats as water):
  // saving shoreline land as coast removed 40-70% of every real-world map's land.
  if (!landFlag) return waterTouchesLand ? 'coast' : 'ocean';

  for (const range of mountainRanges) {
    if (pointInPolygon(lon, lat, range.polygon)) return 'mountain';
    if (distToPolygonBoundary(lon, lat, range.polygon) <= 1) return 'hills';
  }

  const absLat = Math.abs(lat);
  if (absLat > 70) return 'snow';
  if (absLat > 65) return 'tundra';

  if (DESERT_BELTS.some(belt => lon >= belt.lonMin && lon <= belt.lonMax && lat >= belt.latMin && lat <= belt.latMax)) {
    return 'desert';
  }
  if (absLat < 12) return (q + r) % 3 === 0 ? 'grassland' : 'jungle';
  if (absLat < 24) return (q + r) % 2 === 0 ? 'grassland' : 'plains';

  if (lat >= 35 && lat <= 55 && lon >= 50 && lon <= 100) return 'plains';
  if (lat >= 30 && lat <= 47 && lon >= -5 && lon <= 37) return 'grassland';
  if (absLat >= 47 && absLat <= 65) return 'forest';

  return (q + r) % 2 === 0 ? 'grassland' : 'plains';
}

// ── Resource placement ───────────────────────────────────────────────────────

type ResourceZone = {
  resource: string;
  terrain: string;
  lonMin: number; lonMax: number;
  latMin: number; latMax: number;
};

const RESOURCE_ZONES: ResourceZone[] = [
  // Horses
  { resource: 'horses', terrain: 'plains', lonMin: 50,   lonMax: 100,  latMin: 40, latMax: 55 }, // Central Asian steppe
  { resource: 'horses', terrain: 'plains', lonMin: -110, lonMax: -95,  latMin: 30, latMax: 50 }, // Great Plains (Americas)
  { resource: 'horses', terrain: 'plains', lonMin: 35,   lonMax: 55,   latMin: 15, latMax: 30 }, // PATCH: Arabian Peninsula

  // Iron
  { resource: 'iron', terrain: 'hills', lonMin: 5,   lonMax: 30,   latMin: 50, latMax: 65 }, // N. Europe/Scandinavia
  { resource: 'iron', terrain: 'hills', lonMin: 105, lonMax: 120,  latMin: 30, latMax: 45 }, // China
  { resource: 'iron', terrain: 'hills', lonMin: -95, lonMax: -75,  latMin: 40, latMax: 50 }, // Great Lakes (US)
  { resource: 'iron', terrain: 'hills', lonMin: -50, lonMax: -40,  latMin: -22, latMax: -10 }, // PATCH: Brazil/Minas Gerais
  { resource: 'iron', terrain: 'hills', lonMin: 83,  lonMax: 88,   latMin: 21, latMax: 25 }, // PATCH: India/Jharkhand

  // Silk
  { resource: 'silk', terrain: 'grassland', lonMin: 95, lonMax: 115, latMin: 30, latMax: 40 }, // China

  // Spices
  { resource: 'spices', terrain: 'jungle', lonMin: 95,  lonMax: 140, latMin: -10, latMax: 20 }, // SE Asia
  { resource: 'spices', terrain: 'jungle', lonMin: 70,  lonMax: 85,  latMin: 8,   latMax: 20 }, // S. India
  { resource: 'spices', terrain: 'jungle', lonMin: 38,  lonMax: 42,  latMin: -8,  latMax: 0  }, // PATCH: Zanzibar/E. Africa

  // Incense
  { resource: 'incense', terrain: 'desert', lonMin: 40, lonMax: 60, latMin: 15, latMax: 30 }, // Arabian Peninsula
  { resource: 'incense', terrain: 'desert', lonMin: 10, lonMax: 40, latMin: 15, latMax: 30 }, // N. Africa / Horn

  // Gems — terrain MUST be 'hills' (mine required; plantation cannot be built on jungle)
  { resource: 'gems', terrain: 'hills', lonMin: 20,   lonMax: 40,   latMin: -30, latMax: 5  }, // S. Africa
  { resource: 'gems', terrain: 'hills', lonMin: 75,   lonMax: 85,   latMin: 10,  latMax: 25 }, // India
  { resource: 'gems', terrain: 'hills', lonMin: -80,  lonMax: -65,  latMin: -20, latMax: 5  }, // S. America (Andes/Colombia — hills not jungle)
  { resource: 'gems', terrain: 'hills', lonMin: 95,   lonMax: 103,  latMin: 17,  latMax: 27 }, // PATCH: Myanmar
  { resource: 'gems', terrain: 'hills', lonMin: 135,  lonMax: 145,  latMin: -32, latMax: -25 }, // PATCH: Australia

  // Ivory
  { resource: 'ivory', terrain: 'forest', lonMin: 10,  lonMax: 40,   latMin: -15, latMax: 10 }, // Central/West Africa
  { resource: 'ivory', terrain: 'forest', lonMin: 33,  lonMax: 42,   latMin: -10, latMax: 5  }, // PATCH: East Africa
  { resource: 'ivory', terrain: 'forest', lonMin: 75,  lonMax: 105,  latMin: 8,   latMax: 22 }, // PATCH: South Asia

  // Wine — terrain MUST be 'plains' (wine's RESOURCE_DEFINITION terrain)
  { resource: 'wine', terrain: 'plains', lonMin: -5,   lonMax: 30,   latMin: 35, latMax: 47 }, // Mediterranean/France/Iberia
  { resource: 'wine', terrain: 'plains', lonMin: -123, lonMax: -119, latMin: 37, latMax: 39 }, // PATCH: California (Napa)
  { resource: 'wine', terrain: 'plains', lonMin: 18,   lonMax: 22,   latMin: -34, latMax: -32 }, // PATCH: S. Africa (Cape)
  { resource: 'wine', terrain: 'plains', lonMin: -72,  lonMax: -68,  latMin: -37, latMax: -30 }, // PATCH: Chile/Mendoza

  // Copper
  { resource: 'copper', terrain: 'hills', lonMin: -80,  lonMax: -65,  latMin: -35, latMax: 10 }, // S. America (Andes)
  { resource: 'copper', terrain: 'hills', lonMin: -9,   lonMax: -5,   latMin: 37,  latMax: 43 }, // Iberian Peninsula
  { resource: 'copper', terrain: 'hills', lonMin: 25,   lonMax: 30,   latMin: -15, latMax: -8 }, // PATCH: Zambia/DRC
  { resource: 'copper', terrain: 'hills', lonMin: -115, lonMax: -108, latMin: 32,  latMax: 48 }, // PATCH: Arizona/Montana

  // Gold (NEW)
  { resource: 'gold', terrain: 'hills', lonMin: 25,   lonMax: 32,   latMin: -30, latMax: -22 }, // S. Africa (Witwatersrand)
  { resource: 'gold', terrain: 'hills', lonMin: -122, lonMax: -114, latMin: 36,  latMax: 42  }, // California/Sierra Nevada
  { resource: 'gold', terrain: 'hills', lonMin: 120,  lonMax: 150,  latMin: 55,  latMax: 65  }, // Siberia
  { resource: 'gold', terrain: 'hills', lonMin: -3,   lonMax: 2,    latMin: 5,   latMax: 10  }, // W. Africa (Ghana)

  // Silver (NEW)
  { resource: 'silver', terrain: 'hills', lonMin: -107, lonMax: -98, latMin: 20, latMax: 30 }, // Mexico (Zacatecas)
  { resource: 'silver', terrain: 'hills', lonMin: -70,  lonMax: -63, latMin: -24, latMax: -14 }, // Bolivia/Peru (Potosí)
  { resource: 'silver', terrain: 'hills', lonMin: 12,   lonMax: 20,  latMin: 49, latMax: 53 }, // C. Europe (Saxony)

  // Furs (NEW — forest and tundra)
  { resource: 'furs', terrain: 'forest', lonMin: 60,   lonMax: 140,  latMin: 55, latMax: 70 }, // Siberia (forest)
  { resource: 'furs', terrain: 'tundra', lonMin: 60,   lonMax: 140,  latMin: 55, latMax: 70 }, // Siberia (tundra)
  { resource: 'furs', terrain: 'forest', lonMin: -135, lonMax: -70,  latMin: 50, latMax: 70 }, // Canada (forest)
  { resource: 'furs', terrain: 'tundra', lonMin: -135, lonMax: -70,  latMin: 50, latMax: 70 }, // Canada (tundra)
  { resource: 'furs', terrain: 'forest', lonMin: 15,   lonMax: 30,   latMin: 60, latMax: 70 }, // Scandinavia

  // Sheep (NEW — hills and plains)
  { resource: 'sheep', terrain: 'hills',  lonMin: -10, lonMax: 2,   latMin: 50, latMax: 60 }, // British Isles
  { resource: 'sheep', terrain: 'plains', lonMin: 80,  lonMax: 120, latMin: 40, latMax: 52 }, // C. Asia/Mongolia
  { resource: 'sheep', terrain: 'plains', lonMin: -73, lonMax: -60, latMin: -52, latMax: -37 }, // Patagonia
  { resource: 'sheep', terrain: 'hills',  lonMin: -8,  lonMax: 2,   latMin: 38, latMax: 43 }, // Iberia (merino)

  // Cattle (NEW — grassland and plains)
  { resource: 'cattle', terrain: 'plains',    lonMin: -105, lonMax: -95, latMin: 35, latMax: 50 }, // Great Plains
  { resource: 'cattle', terrain: 'grassland', lonMin: -65,  lonMax: -57, latMin: -40, latMax: -28 }, // Argentine Pampas
  { resource: 'cattle', terrain: 'grassland', lonMin: 32,   lonMax: 42,  latMin: -5,  latMax: 10 }, // East Africa

  // Salt (NEW — hills)
  { resource: 'salt', terrain: 'hills', lonMin: 12,  lonMax: 25,  latMin: 47, latMax: 55 }, // C. Europe (Wieliczka)
  { resource: 'salt', terrain: 'hills', lonMin: 44,  lonMax: 58,  latMin: 30, latMax: 38 }, // Zagros/Iran
  { resource: 'salt', terrain: 'hills', lonMin: -70, lonMax: -65, latMin: -25, latMax: -16 }, // Andes (Atacama)
  { resource: 'salt', terrain: 'hills', lonMin: -5,  lonMax: 10,  latMin: 30, latMax: 37 }, // N. Africa/Atlas
];

function placeResourceForTile(
  lon: number,
  lat: number,
  terrain: string,
  seed: number,
): string | null {
  const hash = ((lon * 1000 + lat * 997) | 0) ^ seed;
  const r = (Math.abs(hash) % 1000) / 1000;

  if (terrain === 'mountain' && r < 0.15) {
    return 'stone';
  }

  for (const zone of RESOURCE_ZONES) {
    if (
      terrain === zone.terrain &&
      lon >= zone.lonMin && lon <= zone.lonMax &&
      lat >= zone.latMin && lat <= zone.latMax
    ) {
      const zoneHash = (hash ^ zone.resource.charCodeAt(0) * 37) | 0;
      if ((Math.abs(zoneHash) % 1000) / 1000 < 0.15) {
        return zone.resource;
      }
    }
  }
  return null;
}

// ── Start positions ──────────────────────────────────────────────────────────

const HISTORICAL_HOMELAND_LATLON: Record<string, [number, number]> = {
  egypt:    [31.2, 30.0],
  rome:     [12.5, 41.9],
  greece:   [23.7, 37.9],
  babylon:  [44.4, 32.5],
  persia:   [51.4, 35.7],
  india:    [74.0, 28.6],
  china:    [113.0, 34.3],
  mongolia: [106.9, 47.9],
  japan:    [137.0, 35.7],
  zulu:     [30.0, -29.0],
  england:  [-1.5, 53.0],
  france:   [2.3, 48.9],
  spain:    [-3.7, 40.4],
  viking:   [10.8, 59.9],
  germany:  [10.4, 51.2],
  russia:   [37.6, 55.8],
  ottoman:  [32.9, 39.9],
  aztec:    [-99.1, 19.4],
};

// Fantasy civilizations: Earth only. #251 placed them by hand on the large map; these are those positions' coordinates.
const FANTASY_HOMELAND_LATLON: Record<string, [number, number]> = {
  annuvin:    [105.8, 67.0],
  atlantis:   [-83.2, 35.0],
  avalon:     [-96.8, 39.0],
  gondor:     [69.8, 27.0],
  isengard:   [42.8, 53.0],
  lothlorien: [56.2, 45.0],
  narnia:     [123.8, 63.0],
  prydain:    [-96.8, 51.0],
  rohan:      [83.2, 51.0],
  shire:      [47.2, 49.0],
  wakanda:    [38.2, 1.0],
};

const EARTH_HOMELAND_LATLON: Record<string, [number, number]> = {
  ...HISTORICAL_HOMELAND_LATLON,
  ...FANTASY_HOMELAND_LATLON,
};

const OLD_WORLD_HOMELAND_LATLON: Record<string, [number, number]> = { ...HISTORICAL_HOMELAND_LATLON };
delete (OLD_WORLD_HOMELAND_LATLON as Record<string, unknown>).aztec;

const NEW_WORLD_COLONIZER_LATLON: Record<string, [number, number]> = {
  england: [-75.5, 37.5],
  france:  [-71.2, 46.8],
  spain:   [-95.0, 19.4],
  viking:  [-52.7, 47.5],
  aztec:   [-99.1, 19.4],
};

function latLonToHex(
  lon: number,
  lat: number,
  width: number,
  height: number,
  bounds: MapBounds,
): HexCoord {
  const q = Math.round((lon - bounds.lonMin) / (bounds.lonMax - bounds.lonMin) * width - 0.5);
  const r = Math.round((bounds.latMax - lat) / (bounds.latMax - bounds.latMin) * height - 0.5);
  return {
    q: Math.max(0, Math.min(width - 1, q)),
    r: Math.max(0, Math.min(height - 1, r)),
  };
}

// ── Rivers ───────────────────────────────────────────────────────────────────

type NamedRiver = { name: string; latlon: Array<[number, number]> };

const EARTH_NAMED_RIVERS: NamedRiver[] = [
  { name: 'Nile',        latlon: [[32.5, 5.0],[31.5, 15.0],[31.2, 25.0],[31.2, 30.0]] },
  { name: 'Amazon',      latlon: [[-73.0,-4.0],[-60.0,-3.5],[-50.0,-1.8],[-44.0,-2.5]] },
  { name: 'Yangtze',     latlon: [[99.0, 29.0],[104.0,30.0],[111.0,30.5],[121.0,31.5]] },
  { name: 'Mississippi', latlon: [[-94.0,47.0],[-93.0,44.0],[-91.0,37.0],[-89.0,30.0]] },
  { name: 'Congo',       latlon: [[25.0,-11.0],[20.0,-4.0],[17.0, 1.0],[16.0, 4.0]] },
  { name: 'Rhine',       latlon: [[8.2, 47.5],[7.8, 50.0],[6.8, 51.5],[4.5, 51.9]] },
  { name: 'Ganges',      latlon: [[79.0,27.0],[84.0,25.5],[88.0,24.0],[90.0,23.5]] },
  { name: 'Volga',       latlon: [[33.0,57.0],[46.0,53.0],[48.0,47.0],[48.5,45.0]] },
];

function buildRiverSegments(
  rivers: NamedRiver[],
  width: number,
  height: number,
  bounds: MapBounds,
): RiverSegment[] {
  const segments: RiverSegment[] = [];
  for (const river of rivers) {
    const inBounds = river.latlon.filter(
      ([lon, lat]) => lon >= bounds.lonMin && lon <= bounds.lonMax &&
                      lat >= bounds.latMin && lat <= bounds.latMax,
    );
    if (inBounds.length < 2) continue;
    for (let i = 0; i < inBounds.length - 1; i++) {
      const from = latLonToHex(inBounds[i][0], inBounds[i][1], width, height, bounds);
      const to   = latLonToHex(inBounds[i+1][0], inBounds[i+1][1], width, height, bounds);
      if (from.q !== to.q || from.r !== to.r) {
        segments.push({ from, to });
      }
    }
  }
  return segments;
}

// ── Map generation ───────────────────────────────────────────────────────────

interface MapScriptDef {
  name: string;
  bounds: MapBounds;
  homelandLatLon: Record<string, [number, number]>;
  varPrefix: string;
}

const MAP_SCRIPTS: MapScriptDef[] = [
  {
    name: 'earth',
    bounds: { lonMin: -180, lonMax: 180, ...GEO_LATITUDE_BOUNDS.earth, wrapsHorizontally: true },
    homelandLatLon: EARTH_HOMELAND_LATLON,
    varPrefix: 'EARTH',
  },
  {
    name: 'old-world',
    bounds: { lonMin: -15, lonMax: 150, ...GEO_LATITUDE_BOUNDS['old-world'], wrapsHorizontally: false },
    homelandLatLon: OLD_WORLD_HOMELAND_LATLON,
    varPrefix: 'OLD_WORLD',
  },
  {
    name: 'new-world',
    bounds: { lonMin: -170, lonMax: -30, ...GEO_LATITUDE_BOUNDS['new-world'], wrapsHorizontally: false },
    homelandLatLon: NEW_WORLD_COLONIZER_LATLON,
    varPrefix: 'NEW_WORLD',
  },
];

function generateScript(
  script: MapScriptDef,
  size: MapSize,
  features: Feature[],
  mountainRanges: MountainRange[],
): { tiles: GeoTile[]; starts: Record<string, HexCoord>; rivers: RiverSegment[] } {
  const { width, height } = MAP_DIMENSIONS[size];
  const { bounds } = script;

  const landGrid: boolean[][] = Array.from({ length: height }, () => new Array(width).fill(false));
  for (let r = 0; r < height; r++) {
    for (let q = 0; q < width; q++) {
      const { lon, lat } = hexToLatLon(q, r, width, height, bounds);
      landGrid[r][q] = isLand(lon, lat, features);
    }
  }

  // The game's axial hex directions (src/kernel/hex-utils.ts), wrapping horizontally where the map wraps.
  const AXIAL_DIRECTIONS: ReadonlyArray<readonly [number, number]> = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
  const neighbourCells = (q: number, r: number): Array<[number, number]> => {
    const cells: Array<[number, number]> = [];
    for (const [dq, dr] of AXIAL_DIRECTIONS) {
      let nq = q + dq;
      const nr = r + dr;
      if (nr < 0 || nr >= height) continue;
      if (nq < 0 || nq >= width) {
        if (!bounds.wrapsHorizontally) continue;
        nq = ((nq % width) + width) % width;
      }
      cells.push([nq, nr]);
    }
    return cells;
  };
  const waterTouchesLandGrid: boolean[][] = Array.from({ length: height }, () => new Array(width).fill(false));
  for (let r = 0; r < height; r++) {
    for (let q = 0; q < width; q++) {
      if (landGrid[r][q]) continue;
      waterTouchesLandGrid[r][q] = neighbourCells(q, r).some(([nq, nr]) => landGrid[nr][nq]);
    }
  }

  const tiles: GeoTile[] = [];
  const SEED = 42;
  for (let r = 0; r < height; r++) {
    for (let q = 0; q < width; q++) {
      const { lon, lat } = hexToLatLon(q, r, width, height, bounds);
      const landFlag  = landGrid[r][q];
      const terrain = assignTerrain(lon, lat, landFlag, waterTouchesLandGrid[r][q], mountainRanges, q, r);
      const resource = landFlag ? placeResourceForTile(lon, lat, terrain, SEED) : null;
      tiles.push({ q, r, terrain, resource });
    }
  }

  // Each homeland snaps to the nearest tile that passes the major-civilization start minimum (land, food, production,
  // room for a second city on the same landmass, not polar; `start-quality.ts`, design 2026-11-25), preferring the best
  // scoring tile at that distance, one civilization per tile. Real homelands that fail the minimum on their own
  // (Britain and Japan are a handful of tiles at this resolution; Scandinavia is polar) move to the nearest livable
  // land, so True Start is a historical flavour and never an ocean start (#1837). Closeness between homelands is not
  // limited here: True Start may crowd neighbours, and placement time puts a homeland closer than a capital may be
  // founded to an earlier one through the shared selection. A homeland with no livable tile within MAX_HOMELAND_MOVE
  // steps (a small map has few) is left out and logged, and that civilization is placed by the shared selection too.
  const qualityMap = {
    width,
    height,
    wrapsHorizontally: bounds.wrapsHorizontally,
    tiles: Object.fromEntries(tiles.map(tile => [
      `${tile.q},${tile.r}`,
      { coord: { q: tile.q, r: tile.r }, terrain: tile.terrain, resource: tile.resource },
    ])),
  };
  const quality = createStartQualityIndex(qualityMap, { polarRows: getPolarRowBand(script.name as GeographicMapScript, height) });
  const MAX_HOMELAND_MOVE = 8;
  const terrainAt = new Map(tiles.map(tile => [`${tile.q},${tile.r}`, tile.terrain]));
  const CITY_TERRAIN_BLOCKED = new Set(['ocean', 'coast', 'mountain', 'snow', 'volcanic']);
  const NEIGHBOUR_UNWORKABLE = new Set(['ocean', 'mountain', 'volcanic', 'desert', 'snow']);
  const starts: Record<string, HexCoord> = {};
  for (const [civId, [lon, lat]] of Object.entries(script.homelandLatLon)) {
    if (lon < bounds.lonMin || lon > bounds.lonMax || lat < bounds.latMin || lat > bounds.latMax) continue;
    const origin = latLonToHex(lon, lat, width, height, bounds);
    let best: { q: number; r: number; distance: number; score: number } | null = null;
    const seen = new Set<string>([`${origin.q},${origin.r}`]);
    let frontier: Array<[number, number]> = [[origin.q, origin.r]];
    for (let distance = 0; distance <= MAX_HOMELAND_MOVE && frontier.length > 0; distance++) {
      for (const [q, r] of frontier) {
        // The start tile itself must be one a city can stand on; the minimum judges the land around it.
        if (CITY_TERRAIN_BLOCKED.has(terrainAt.get(`${q},${r}`) ?? 'ocean')) continue;
        // The older homeland contract (map-validation.ts `hasWorkableSurroundings`, pinned by
        // earth-map-starting-positions.test.ts): at least two neighbours a city can work.
        if (neighbourCells(q, r).filter(([nq, nr]) => !NEIGHBOUR_UNWORKABLE.has(terrainAt.get(`${nq},${nr}`) ?? 'ocean')).length < 2) continue;
        if (!quality.passesFloor({ q, r }, 'major')) continue;
        if (Object.values(starts).some(other => other.q === q && other.r === r)) continue;
        const score = quality.assess({ q, r }).score;
        if (!best || score > best.score) best = { q, r, distance, score };
      }
      if (best) break;
      const next: Array<[number, number]> = [];
      for (const [q, r] of frontier) {
        for (const [nq, nr] of neighbourCells(q, r)) {
          const key = `${nq},${nr}`;
          if (!seen.has(key)) { seen.add(key); next.push([nq, nr]); }
        }
      }
      frontier = next;
    }
    if (!best) {
      console.warn(`    ${script.name}/${size}: ${civId} has no livable start within ${MAX_HOMELAND_MOVE} tiles of ${lon},${lat}; left out (placed by the shared selection)`);
      continue;
    }
    if (best.distance > 0) console.log(`    ${script.name}/${size}: ${civId} moved ${best.distance} tile(s) to the nearest livable start`);
    starts[civId] = { q: best.q, r: best.r };
  }

  const rivers = buildRiverSegments(EARTH_NAMED_RIVERS, width, height, bounds);
  return { tiles, starts, rivers };
}

// ── Code generation ──────────────────────────────────────────────────────────

function emitDataFile(
  slug: string,
  varPrefix: string,
  sizeData: Record<MapSize, { tiles: GeoTile[]; starts: Record<string, HexCoord>; rivers: RiverSegment[] }>,
): void {
  const bySize = <T>(pick: (d: (typeof sizeData)[MapSize]) => T) =>
    Object.fromEntries(Object.entries(sizeData).map(([size, d]) => [size, pick(d)]));

  // Bulk geography: a JSON asset fetched on demand by src/domain/world/geo-map-data.queries.ts (#1456).
  const jsonPath = path.join(ROOT, 'src', 'domain', 'world', 'geo-data', `${slug}-map.json`);
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ tiles: bySize(d => d.tiles), rivers: bySize(d => d.rivers) }), 'utf8');
  console.log(`Wrote ${jsonPath}`);

  // Start anchors: a small module imported eagerly (placement, advisor), kept apart from the bulk data.
  const startsPath = path.join(ROOT, 'src', 'domain', 'world', `${slug}-start-anchors.catalog.ts`);
  const content = `// AUTO-GENERATED by scripts/generate-earth-maps.ts — do not edit manually.
// Run \`yarn generate-maps\` to regenerate. Kept apart from the bulk tile/river data so the
// start anchors stay cheap to import synchronously (#1456).
import type { HexCoord } from '@/kernel/hex';

export const ${varPrefix}_START_POSITIONS: Record<'small' | 'medium' | 'large', Record<string, HexCoord>> = ${JSON.stringify(bySize(d => d.starts), null, 2)} as const;
`;
  fs.writeFileSync(startsPath, content, 'utf8');
  console.log(`Wrote ${startsPath}`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const geoJSON = await fetchGeoJSON();
  const features = geoJSON.features;

  const mountainRanges: MountainRange[] = (
    JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mountain-ranges.json'), 'utf8')) as {
      ranges: MountainRange[];
    }
  ).ranges;

  for (const script of MAP_SCRIPTS) {
    console.log(`\nGenerating ${script.name}…`);
    const sizeData: Record<string, ReturnType<typeof generateScript>> = {};
    for (const size of ['small', 'medium', 'large'] as const) {
      console.log(`  ${size}…`);
      sizeData[size] = generateScript(script, size, features, mountainRanges);
    }
    emitDataFile(script.name, script.varPrefix, sizeData as Record<MapSize, ReturnType<typeof generateScript>>);
  }

  console.log('\nDone.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
