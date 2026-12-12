import { relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dirname, '../..');

export function sourcePath(context) {
  return relative(root, context.physicalFilename).split(sep).join('/');
}

export function nameOf(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'Literal') return node.value;
  if (node?.type === 'MemberExpression') {
    return node.computed ? node.property.type === 'Literal' && node.property.value : node.property.name;
  }
}

export function callName(node) {
  return node?.type === 'CallExpression' ? nameOf(node.callee) : undefined;
}

export function someNode(node, sourceCode, matches) {
  if (!node) return false;
  if (matches(node)) return true;
  return (sourceCode.visitorKeys[node.type] ?? []).some(key => {
    const child = node[key];
    return Array.isArray(child) ? child.some(value => someNode(value, sourceCode, matches)) : someNode(child, sourceCode, matches);
  });
}

export function hasTrailingExemption(node, sourceCode, marker) {
  let enclosing = node;
  while (enclosing?.parent && enclosing.parent.loc.end.line === node.loc.end.line
    && !['Program', 'BlockStatement'].includes(enclosing.parent.type)) {
    enclosing = enclosing.parent;
  }
  return sourceCode.getCommentsAfter(enclosing).some(comment => comment.loc.start.line === enclosing.loc.end.line
    && comment.value.trim().startsWith(`${marker}:`) && comment.value.trim().length > marker.length + 1);
}
