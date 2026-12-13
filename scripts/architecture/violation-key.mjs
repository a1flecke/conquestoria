export const violationKey = (violation) =>
  [violation.rule.name, violation.from, violation.to, ...(violation.cycle ?? []).map((step) => step.name)].join(' | ');
