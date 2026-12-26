const KERNEL_PATHS = ['^src/kernel/'];

const ENGINE_PATHS = [
  '^src/engine/',
  '^src/core/(game-state|opponent-[^/]+)\\.ts$',
];

const DOMAIN_PATHS = [
  '^src/systems/',
  '^src/core/types\\.ts$',
  '^src/core/types/',
  '^src/core/(pirate-state|autonomy-state|notification-log|working-state)\\.ts$',
];

const APPLICATION_PATHS = ['^src/application/', '^src/app/', '^src/presentation/', '^src/ui/notification-routes/'];

export const ADAPTER_GROUPS = [
  { name: 'ui', path: ['^src/adapters/ui/', '^src/ui/'], pathNot: ['^src/ui/notification-routes/'] },
  { name: 'renderer', path: ['^src/adapters/renderer/', '^src/renderer/'], pathNot: [] },
  { name: 'input', path: ['^src/adapters/input/', '^src/input/'], pathNot: [] },
  { name: 'audio', path: ['^src/adapters/audio/', '^src/audio/'], pathNot: [] },
  { name: 'storage', path: ['^src/adapters/storage/', '^src/storage/(db|save-manager|save-file-transfer|settings-merge)\\.ts$'], pathNot: [] },
  { name: 'platform', path: ['^src/adapters/platform/', '^src/platform/'], pathNot: [] },
  { name: 'devtools', path: ['^src/adapters/devtools/', '^src/testing/(e2e-[^/]+|freight-[^/]+)\\.ts$'], pathNot: [] },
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
