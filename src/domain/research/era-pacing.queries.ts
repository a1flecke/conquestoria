import { ERA_PACING_PROFILES, type EraPacingProfile } from './era-pacing-profiles.catalog';

export function requireEraPacingProfile(era: number): EraPacingProfile {
  const profile = ERA_PACING_PROFILES.get(era);
  if (!profile) throw new Error(`Missing authored pacing profile for era ${era}`);
  return profile;
}

export function getEraAdvancementFraction(era: number): number {
  return requireEraPacingProfile(era).advancementFraction;
}

export function getFrontierPacingProfile(era: number): EraPacingProfile {
  const normalizedEra = Number.isFinite(era) ? Math.max(1, Math.floor(era)) : 1;
  const availableEra = [...ERA_PACING_PROFILES.keys()]
    .filter(candidate => candidate <= normalizedEra)
    .at(-1) ?? 1;
  return requireEraPacingProfile(availableEra);
}
