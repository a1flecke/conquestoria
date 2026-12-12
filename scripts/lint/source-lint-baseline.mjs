import { createHash } from 'node:crypto';

export function fingerprint(message, lines) {
  const source = lines.slice(message.line - 1, message.endLine ?? message.line)
    .map(line => line.trim()).join('\n');
  return createHash('sha256').update(JSON.stringify([message.ruleId, message.message, source]))
    .digest('base64url').slice(0, 22);
}

export function countFindings(findings) {
  const counts = new Map();
  for (const finding of findings) counts.set(finding, (counts.get(finding) ?? 0) + 1);
  return counts;
}

export function parseBaseline(content, validFile) {
  const files = new Map();
  for (const row of content.trimEnd().split('\n')) {
    if (row.startsWith('#')) continue;
    const [file, entries, extra] = row.split('\t');
    if (!validFile(file) || files.has(file) || !entries || extra !== undefined) {
      throw new Error(`Invalid or duplicate baseline file: ${file}`);
    }
    const findings = new Map();
    for (const entry of entries.split(' ')) {
      const match = /^([\w-]{22})(?:\*([2-9]|[1-9]\d+))?$/.exec(entry);
      if (!match || findings.has(match[1]) || !Number.isSafeInteger(Number(match[2] ?? 1))) {
        throw new Error(`Invalid or duplicate baseline fingerprint in ${file}: ${entry}`);
      }
      findings.set(match[1], Number(match[2] ?? 1));
    }
    files.set(file, findings);
  }
  return files;
}

export function formatBaseline(files) {
  const rows = ['# Existing source lint findings. See scripts/lint/README.md.'];
  for (const [file, findings] of [...files].sort()) {
    if (!findings.size) continue;
    const entries = [...findings].sort().map(([id, count]) => count === 1 ? id : `${id}*${count}`);
    rows.push(`${file}\t${entries.join(' ')}`);
  }
  return `${rows.join('\n')}\n`;
}

export function compareFindings(current, expected = new Map()) {
  const added = new Map();
  const removed = new Map();
  for (const [id, count] of current) {
    const increase = count - (expected.get(id) ?? 0);
    if (increase > 0) added.set(id, increase);
  }
  for (const [id, count] of expected) {
    const decrease = count - (current.get(id) ?? 0);
    if (decrease > 0) removed.set(id, decrease);
  }
  return { added, removed };
}
