// Only mandatory merge-gate jobs qualify for local deferral. CI additionally
// compares this set with live Vitest discovery.
export const SHARDS = [
  'test-suite-shard-a',
  'test-suite-shard-b',
  'test-suite-shard-c',
  'test-suite-shard-d',
  'test-suite-shard-corpus',
];

export function assignedTests(manifest) {
  if (manifest?.schemaVersion !== 1 || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files) || !manifest.shards) {
    throw new Error('CI shard manifest has an unsupported schema');
  }
  const assignments = [];
  for (const shard of SHARDS) {
    const files = manifest.shards[shard];
    if (!Array.isArray(files)) throw new Error(`CI shard manifest is missing ${shard}`);
    assignments.push(...files);
  }
  const uniqueAssignments = new Set(assignments);
  if (assignments.some(path => typeof path !== 'string' || !path.startsWith('tests/')) || uniqueAssignments.size !== assignments.length) {
    throw new Error('CI shard manifest contains an invalid or duplicate assignment');
  }
  const weightedFiles = Object.keys(manifest.files);
  if (weightedFiles.length !== uniqueAssignments.size || weightedFiles.some(path => !uniqueAssignments.has(path))) {
    throw new Error('CI timings and required shard assignments disagree');
  }
  return uniqueAssignments;
}
