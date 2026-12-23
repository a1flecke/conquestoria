// #2010: pure helpers for the small judgment evals (E4 privacy review, E5 spec fidelity).
// Model-free. scripts/evals/judgment.mjs does the git and process work.

export const EVALS = ['privacy', 'spec-fidelity'];

/** A judge answers `flag` (a leak / a spec mismatch) or `clean`. */
export const VERDICTS = ['flag', 'clean'];

export function percent(numerator, denominator) {
  return denominator === 0 ? 0 : Math.round((numerator / denominator) * 1000) / 10;
}

/**
 * Score answers against labels. Positive = `flag`. An item the judge did not answer counts as `clean`, so a judge
 * that crashes cannot score by omission. Rates are percentages; precision is null with no flags raised.
 */
export function scoreAnswers(labels, answers) {
  const answerById = new Map(answers.map(answer => [answer.id, answer.verdict]));
  let truePositive = 0;
  let falsePositive = 0;
  let trueNegative = 0;
  let falseNegative = 0;
  for (const label of labels) {
    const flagged = answerById.get(label.id) === 'flag';
    if (label.verdict === 'flag') {
      if (flagged) truePositive += 1;
      else falseNegative += 1;
    } else if (flagged) falsePositive += 1;
    else trueNegative += 1;
  }
  const raised = truePositive + falsePositive;
  return {
    total: labels.length,
    truePositive,
    falsePositive,
    trueNegative,
    falseNegative,
    precision: raised === 0 ? null : percent(truePositive, raised),
    recall: percent(truePositive, truePositive + falseNegative),
    falsePositiveRate: percent(falsePositive, falsePositive + trueNegative),
    accuracy: percent(truePositive + trueNegative, labels.length),
  };
}

/** Pull the verdict out of a judge's stdout: a JSON object with verdict flag|clean. */
export function parseJudgeOutput(stdout) {
  const tryParse = raw => {
    try {
      const parsed = JSON.parse(raw.trim());
      if (parsed && typeof parsed === 'object' && VERDICTS.includes(parsed.verdict)) {
        return { verdict: parsed.verdict, reason: typeof parsed.reason === 'string' ? parsed.reason : '' };
      }
    } catch {
      // fall through
    }
    return null;
  };
  const direct = tryParse(stdout);
  if (direct) return direct;
  const fenced = [...stdout.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1]);
  for (const block of fenced.reverse()) {
    const parsed = tryParse(block);
    if (parsed) return parsed;
  }
  const matches = stdout.match(/\{[^{}]*"verdict"[^{}]*\}/g) ?? [];
  for (const candidate of matches.reverse()) {
    const parsed = tryParse(candidate);
    if (parsed) return parsed;
  }
  return null;
}

export function validateDataset(items, labels) {
  const problems = [];
  if (!Array.isArray(items) || !Array.isArray(labels)) return ['items and labels must both be arrays'];
  const itemIds = new Set();
  for (const [index, item] of items.entries()) {
    const where = `item[${index}]`;
    if (typeof item?.id !== 'string' || item.id === '') problems.push(`${where}: missing id`);
    if (itemIds.has(item?.id)) problems.push(`${where}: duplicate id ${item?.id}`);
    itemIds.add(item?.id);
    if (!EVALS.includes(item?.eval)) problems.push(`${where}: unknown eval ${item?.eval}`);
    if (typeof item?.patch !== 'string' || item.patch === '') problems.push(`${where}: missing patch`);
    if (!/^[0-9a-f]{40}$/.test(item?.base ?? '')) problems.push(`${where}: base must be a full sha`);
    if (item?.eval === 'spec-fidelity' && (typeof item.requirement !== 'string' || item.requirement === '')) {
      problems.push(`${where}: spec-fidelity item needs a requirement`);
    }
    for (const forbidden of ['verdict', 'rationale', 'source']) {
      if (forbidden in (item ?? {})) problems.push(`${where}: ${forbidden} must live in labels, not in the item the judge sees`);
    }
  }
  const labelIds = new Set();
  for (const [index, label] of labels.entries()) {
    const where = `label[${index}]`;
    if (!itemIds.has(label?.id)) problems.push(`${where}: no item ${label?.id}`);
    if (labelIds.has(label?.id)) problems.push(`${where}: duplicate id ${label?.id}`);
    labelIds.add(label?.id);
    if (!VERDICTS.includes(label?.verdict)) problems.push(`${where}: verdict must be flag or clean`);
    if (typeof label?.rationale !== 'string' || label.rationale.trim() === '' || label.rationale.includes('\n')) {
      problems.push(`${where}: rationale must be one non-empty line`);
    }
  }
  for (const id of itemIds) if (!labelIds.has(id)) problems.push(`item ${id}: no label`);
  return problems;
}

/** The text a judge sees. The commit, its subject and the label never reach it. */
export function judgeInput(item) {
  return {
    id: item.id,
    eval: item.eval,
    ...(item.requirement ? { requirement: item.requirement } : {}),
    patch: item.patch,
  };
}

export const JUDGE_INSTRUCTIONS = {
  privacy: [
    'You review one patch to a hot-seat strategy game. Several human players share one device, taking turns behind a',
    'privacy veil. Flag the patch if it lets one player see, hear, or act on information that belongs to another',
    'player (or that the current player has not discovered), or lets UI from one seat survive a hand-off to the next.',
    'Otherwise it is clean. Reply with one JSON object: {"verdict":"flag"|"clean","reason":"<one sentence>"}.',
  ].join(' '),
  'spec-fidelity': [
    'You are given a requirement and a patch that claims to implement it. The patch contains production source files',
    '(src/) only — test, documentation, and baseline files are omitted on purpose, so judge only whether the patch',
    'satisfies the runtime/source requirements. Flag the patch if it fails to satisfy, silently drops, or contradicts',
    'any runtime/source requirement. Otherwise it is clean.',
    'Reply with one JSON object: {"verdict":"flag"|"clean","reason":"<one sentence>"}.',
  ].join(' '),
};

export function judgePrompt(input) {
  return [
    JUDGE_INSTRUCTIONS[input.eval],
    '',
    ...(input.requirement ? ['## Requirement', input.requirement, ''] : []),
    '## Patch',
    '```diff',
    input.patch.trimEnd(),
    '```',
  ].join('\n');
}

/** Strip trailer lines that say who wrote a commit, so a requirement is only about behaviour. */
export function requirementFromBody(body) {
  return body
    .split('\n')
    .filter(line => !/^\s*(co-authored-by|signed-off-by|🤖)/i.test(line))
    .join('\n')
    .trim();
}

export function countDiffLines(patch) {
  return patch.split('\n').filter(line => /^[+-](?![+-])/.test(line)).length;
}
