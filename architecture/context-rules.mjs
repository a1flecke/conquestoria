/** A domain file's name states its one role: `<name>.<role>.ts`, or `index.ts` for what a context makes public. */
export const DOMAIN_FILE_PATTERN = /^src\/domain\/[a-z-]+\/(index|[a-z0-9-]+\.(types|catalog|queries|rules|commands|turn|view))\.ts$/;

const DOMAIN = '^src/domain/';
const SHARED_STATE = '^src/core/types(\\.ts$|/)';
const TYPES_FILE = '^src/domain/[^/]+/[^/]+\\.types\\.ts$';
const PUBLIC_API = '^src/domain/[^/]+/index\\.ts$';

const escapeRegExp = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
const folderOf = (name) => `^src/domain/${name}/`;
const hasMoved = (context) => context.files.some((file) => file.startsWith(`src/domain/${context.name}/`));
const homesOf = (context) => [folderOf(context.name), ...context.files.map((file) => `^${escapeRegExp(file)}$`)];

const PUBLIC_API_RULES = [
  {
    name: 'context-public-api-only',
    comment: 'A bounded context is used through its index.ts, so its files can change without touching other contexts or layers (#2056).',
    severity: 'error',
    from: { path: '^src/', pathNot: [DOMAIN, SHARED_STATE] },
    to: { path: DOMAIN, pathNot: [PUBLIC_API] },
  },
  {
    name: 'context-public-api-only-between-contexts',
    comment: 'A bounded context uses another one through its index.ts only (#2056).',
    severity: 'error',
    from: { path: '^src/domain/([^/]+)/' },
    to: { path: DOMAIN, pathNot: ['^src/domain/$1/', PUBLIC_API] },
  },
  {
    name: 'shared-state-imports-context-types-only',
    comment: 'The shared state types may be assembled from each context\'s *.types.ts and from nothing else in it (#2056, owner decision 6).',
    severity: 'error',
    from: { path: SHARED_STATE },
    to: { path: DOMAIN, pathNot: [TYPES_FILE] },
  },
  {
    name: 'context-read-side-not-to-write-side',
    comment: 'Types, catalogs, queries and views never import rules, commands or turn processing, so reading state cannot reach code that changes it (#2056).',
    severity: 'error',
    from: { path: '^src/domain/.+\\.(types|catalog|queries|view)\\.ts$' },
    to: { path: '^src/domain/.+\\.(rules|commands|turn)\\.ts$' },
  },
];

/** The rules that hold for each context whose files have moved to `src/domain/<name>/`. */
export function contextRules(map) {
  const byName = new Map(map.contexts.map((context) => [context.name, context]));
  const dependencies = map.contexts.filter(hasMoved).map((context) => ({
    name: `context-${context.name}-dependencies`,
    comment: `${context.name} may use only the contexts its dependsOn lists in architecture/context-map.json (#2056).`,
    severity: 'error',
    from: { path: folderOf(context.name) },
    to: {
      path: '^src/(domain|systems)/',
      pathNot: [folderOf(context.name), ...context.dependsOn.flatMap((name) => homesOf(byName.get(name)))],
    },
  }));
  return [...PUBLIC_API_RULES, ...dependencies];
}
