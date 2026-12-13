const KERNEL_PATHS = [
  '^src/core/(event-bus|id-counters|owner-kind|html-safety|record-entry)\\.ts$',
  '^src/core/types/(hex|ids)\\.ts$',
  '^src/systems/(hex-utils|binary-heap|simulation-rng|deterministic-[^/]+)\\.ts$',
];

const ENGINE_PATHS = [
  '^src/core/round-phases/',
  '^src/core/(turn-manager|turn-cycling|completed-round-[^/]+|game-state|game-event-buffer|hotseat-[^/]+|opponent-[^/]+)\\.ts$',
  '^src/ai/',
  '^src/storage/(save-migrations|save-schema-version|research-cost-migration-v24|[^/]+-normalization)\\.ts$',
  '^src/storage/migrations/',
  '^src/systems/map-generator\\.ts$',
  '^src/systems/[^/]+-map-generator\\.ts$',
  '^src/systems/[^/]+-start-positions\\.ts$',
  '^src/testing/(scenario-builder|scenario-types|scenarios)\\.ts$',
  '^src/testing/scenario-steps/',
];

const DOMAIN_PATHS = [
  '^src/systems/',
  '^src/core/types\\.ts$',
  '^src/core/types/',
  '^src/core/(pirate-state|autonomy-state|notification-log)\\.ts$',
];

const APPLICATION_PATHS = ['^src/app/', '^src/presentation/', '^src/ui/notification-routes/'];

export const ADAPTER_GROUPS = [
  { name: 'ui', path: ['^src/ui/'], pathNot: ['^src/ui/notification-routes/'] },
  { name: 'renderer', path: ['^src/renderer/'], pathNot: [] },
  { name: 'input', path: ['^src/input/'], pathNot: [] },
  { name: 'audio', path: ['^src/audio/'], pathNot: [] },
  { name: 'storage', path: ['^src/storage/(db|save-manager|save-file-transfer|settings-merge)\\.ts$'], pathNot: [] },
  { name: 'platform', path: ['^src/platform/'], pathNot: [] },
  { name: 'devtools', path: ['^src/testing/(e2e-[^/]+|freight-[^/]+)\\.ts$'], pathNot: [] },
];

export const LAYERS = [
  { name: 'kernel', rank: 0, path: KERNEL_PATHS, pathNot: [] },
  { name: 'domain', rank: 1, path: DOMAIN_PATHS, pathNot: [...KERNEL_PATHS, ...ENGINE_PATHS] },
  { name: 'engine', rank: 2, path: ENGINE_PATHS, pathNot: [] },
  { name: 'application', rank: 3, path: APPLICATION_PATHS, pathNot: [] },
  {
    name: 'adapters',
    rank: 4,
    path: ADAPTER_GROUPS.flatMap((group) => group.path),
    pathNot: ADAPTER_GROUPS.flatMap((group) => group.pathNot),
  },
  { name: 'root', rank: 5, path: ['^src/main\\.ts$'], pathNot: [] },
];

export const SOURCE_FILE_PATTERN = /^src\/.+\.tsx?$/;
export const EXCLUDED_SOURCE_PATTERN = /\.d\.ts$/;

const matchesAny = (patterns, file) => patterns.some((pattern) => new RegExp(pattern).test(file));

export const isInGroup = (group, file) => matchesAny(group.path, file) && !matchesAny(group.pathNot, file);

export const layersOf = (file) => LAYERS.filter((layer) => isInGroup(layer, file)).map((layer) => layer.name);

export const adapterGroupsOf = (file) =>
  ADAPTER_GROUPS.filter((group) => isInGroup(group, file)).map((group) => group.name);
