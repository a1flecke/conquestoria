import { getImprovementDisplayName, getResourceDefinition } from '@/domain/resources';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getWonderDefinition } from '@/domain/world';
import { getPlayerViewTile, type PlayerView } from '@/engine/views';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, wrapHexCoord } from '@/kernel/hex-utils';
import { entryOf } from '@/kernel/record-entry';

export interface PlayerTileTooltipLine {
  readonly label: string;
  readonly value: string;
}

function words(value: string): string {
  const spaced = value.replace(/[-_]/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function titleCase(value: string): string {
  return value
    .replace(/_/g, ' ')
    .replace(/\b\w/g, char => char.toUpperCase());
}

function resolveKnownActorName(view: PlayerView, ownerId: string): string {
  return entryOf(view.knownCivs, ownerId)?.name
    ?? entryOf(view.knownMinorCivs, ownerId)?.name
    ?? ownerId;
}

/**
 * Pure one-sentence tile summary/tooltip computed strictly from `PlayerView` (#2468).
 * Never reads raw `GameState`: unexplored tiles, unknown seats, untrusted fog tiles,
 * unrevealed strategic deposits, and concealed units cannot leak here by construction.
 */
export function describePlayerViewTile(view: PlayerView, coord: HexCoord): string {
  const tileView = getPlayerViewTile(view, coord);
  const place = `${coord.q}, ${coord.r}`;

  if (!view.viewerExists || tileView.visibility === 'unexplored') {
    return `Hex ${place}: unexplored.`;
  }

  if (tileView.visibility === 'fog') {
    if (!tileView.trusted || !tileView.observation) {
      return `Hex ${place}: in fog, nothing known.`;
    }
    const { observation } = tileView;
    const parts = [`${words(observation.terrain)} at ${place}`];
    if (observation.resource) {
      const resDef = getResourceDefinition(observation.resource);
      if (resDef) parts.push(`resource: ${resDef.name}`);
    }
    if (observation.city) {
      parts.push(`last seen: city of ${observation.city.name}`);
    }
    parts.push('out of sight, in fog');
    return `${parts.join(', ')}.`;
  }

  const parts = [`${words(tileView.terrain)} at ${place}`];
  if (tileView.resource) {
    const resDef = getResourceDefinition(tileView.resource);
    if (resDef) parts.push(`resource: ${resDef.name}`);
  }
  if (tileView.cityId) {
    const city = entryOf(view.cities, tileView.cityId);
    if (city) {
      parts.push(
        city.isOwn
          ? `your city ${city.name}`
          : `city ${city.name} (${resolveKnownActorName(view, city.owner)})`,
      );
    }
  }
  for (const unitId of tileView.unitIds) {
    const unit = entryOf(view.units, unitId);
    if (!unit) continue;
    const name = UNIT_DEFINITIONS[unit.type].name;
    parts.push(
      unit.isOwn
        ? `your ${name}`
        : `${resolveKnownActorName(view, unit.owner)} ${name}`,
    );
  }
  return `${parts.join(', ')}.`;
}

/**
 * Pure structured tile inspection lines projected strictly from `PlayerView` (#2468).
 * Shared by the live territory inspection panel and tooltip privacy tests.
 */
export function buildPlayerTileInspectionLines(view: PlayerView, coord: HexCoord): readonly PlayerTileTooltipLine[] {
  const tileView = getPlayerViewTile(view, coord);
  if (!view.viewerExists || tileView.visibility === 'unexplored') {
    return [];
  }

  const canonical = view.map.wrapsHorizontally ? wrapHexCoord(coord, view.map.width) : coord;
  const key = hexKey(canonical);
  const rivalLandmarkLabels = view.knownRivalLegendaryLandmarks
    .filter(entry => hexKey(entry.coord) === key)
    .map(entry => `${entry.wonderName} in ${entry.cityName}`);

  if (tileView.visibility === 'fog') {
    const lines: PlayerTileTooltipLine[] = [];
    if (tileView.trusted && tileView.observation) {
      const obs = tileView.observation;
      lines.push({ label: 'Terrain', value: titleCase(obs.terrain) });
      lines.push({ label: 'Elevation', value: titleCase(obs.elevation) });
      if (obs.resource) {
        const resDef = getResourceDefinition(obs.resource);
        if (resDef) {
          lines.push({ label: 'Resource', value: `${resDef.name} (${resDef.type})` });
          if (obs.owner === view.viewerId) {
            const isOwnCityCenter = obs.city?.owner === view.viewerId;
            if (isOwnCityCenter) {
              lines.push({ label: 'Harvest', value: '✓ Available — city tile, tech researched' });
            } else {
              const reqImprov = resDef.requiredImprovement;
              const improvName = getImprovementDisplayName(reqImprov);
              if (obs.improvement === reqImprov && obs.improvementTurnsLeft === 0) {
                lines.push({ label: 'Harvest', value: `✓ Available — ${improvName} built` });
              } else if (obs.improvement === reqImprov && obs.improvementTurnsLeft > 0) {
                lines.push({ label: 'Harvest', value: `⏳ ${improvName} in progress (${obs.improvementTurnsLeft} turns)` });
              } else {
                lines.push({ label: 'Harvest', value: `✗ Needs ${improvName} to harvest` });
              }
            }
          }
        }
      }
      if (obs.improvement !== 'none') {
        lines.push({ label: 'Improvement', value: getImprovementDisplayName(obs.improvement) });
      }
      if (obs.hasRail) {
        lines.push({ label: 'Road', value: 'Railroad' });
      } else if (obs.hasRoad) {
        lines.push({ label: 'Road', value: 'Built' });
      }
      if (obs.wonder) {
        lines.push({ label: 'Wonder', value: getWonderDefinition(obs.wonder)?.name ?? obs.wonder });
      }
      if (obs.owner) {
        lines.push({ label: 'Last seen owner', value: resolveKnownActorName(view, obs.owner) });
      }
      if (obs.city) {
        lines.push({ label: 'Last seen city', value: `${obs.city.name} (Pop ${obs.city.population})` });
      }
    }
    if (rivalLandmarkLabels.length > 0) {
      lines.push({ label: 'Known rival legendary landmark', value: rivalLandmarkLabels.join(', ') });
    }
    return lines;
  }

  const lines: PlayerTileTooltipLine[] = [
    { label: 'Terrain', value: titleCase(tileView.terrain) },
    { label: 'Elevation', value: titleCase(tileView.elevation) },
  ];

  if (tileView.resource) {
    const resDef = getResourceDefinition(tileView.resource);
    if (resDef) {
      lines.push({ label: 'Resource', value: `${resDef.name} (${resDef.type})` });
      if (tileView.owner === view.viewerId) {
        const city = tileView.cityId ? entryOf(view.cities, tileView.cityId) : undefined;
        const isOwnCityCenter = city?.isOwn === true;
        let statusText: string;
        if (isOwnCityCenter) {
          statusText = '✓ Available — city tile, tech researched';
        } else {
          const reqImprov = resDef.requiredImprovement;
          const improvName = getImprovementDisplayName(reqImprov);
          if (tileView.improvement === reqImprov && tileView.improvementTurnsLeft === 0) {
            statusText = `✓ Available — ${improvName} built`;
          } else if (tileView.improvement === reqImprov && tileView.improvementTurnsLeft > 0) {
            statusText = `⏳ ${improvName} in progress (${tileView.improvementTurnsLeft} turns)`;
          } else {
            statusText = `✗ Needs ${improvName} to harvest`;
          }
        }
        lines.push({ label: 'Harvest', value: statusText });
      }
    }
  }

  if (tileView.improvement !== 'none') {
    lines.push({ label: 'Improvement', value: getImprovementDisplayName(tileView.improvement) });
  }
  if (tileView.hasRoad) {
    lines.push({ label: 'Road', value: 'Built' });
  } else if (tileView.roadTurnsLeft > 0) {
    lines.push({ label: 'Road', value: `In progress (${tileView.roadTurnsLeft} turns)` });
  }
  if (tileView.wonder) {
    lines.push({ label: 'Wonder', value: getWonderDefinition(tileView.wonder)?.name ?? tileView.wonder });
  }
  lines.push({
    label: 'Owner',
    value: tileView.owner ? resolveKnownActorName(view, tileView.owner) : 'Unclaimed',
  });
  if (rivalLandmarkLabels.length > 0) {
    lines.push({ label: 'Known rival legendary landmark', value: rivalLandmarkLabels.join(', ') });
  }
  return lines;
}
