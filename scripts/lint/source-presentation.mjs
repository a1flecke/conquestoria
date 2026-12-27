import { callName, nameOf, someNode, sourcePath } from './source-ast.mjs';

const buttonOwners = new Set(['src/adapters/ui/ui-kit.ts', 'src/adapters/ui/primary-action-bar.ts']);

export const sourcePresentation = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      color: 'Validate game colors with sanitizeHexColor before interpolating them into HTML or SVG.',
      button: 'Use createGameButton from ui-kit or assign the button its own style.',
      placeholder: 'Populate this return field or remove it.',
      pixelSize: 'Derive sprite overlay dimensions from camera.hexSize and SPRITE_OVERLAY_WORLD_SIZE_FACTOR.',
      svgSize: 'Use responsive width="100%" and height="100%" in the live SVG fallback.',
      globalSprite: 'Use named sprite exports instead of assigning sprites to window.',
      react: 'Use the custom sprite JSX runtime instead of React or React DOM.',
    },
  },
  create(context) {
    const path = sourcePath(context);
    const { sourceCode } = context;
    const needsButtonStyle = (path.startsWith('src/adapters/ui/') || path.startsWith('src/application/notification-routes/')) && !buttonOwners.has(path);
    const isSprite = path.startsWith('src/adapters/renderer/sprites/');
    const isOverlay = path === 'src/adapters/renderer/sprite-overlay.ts';
    const isFallback = path === 'src/adapters/renderer/sprites/v2/index.ts';
    const buttons = [];
    const styleLines = new Set();
    const report = (node, messageId) => context.report({ node, messageId });

    function checkDimensions(node, text) {
      if (isOverlay && /(?:width|height)\s*:\s*\d+px\b/.test(text)) report(node, 'pixelSize');
      if (isFallback && /(?:width|height)\s*=\s*["']\d+["']/.test(text)) report(node, 'svgSize');
    }

    function checkImport(node) {
      if (isSprite && typeof node.source?.value === 'string' && /^(?:react|react-dom)(?:\/|$)/.test(node.source.value)) report(node, 'react');
    }

    return {
      ImportDeclaration: checkImport,
      ExportNamedDeclaration: checkImport,
      ExportAllDeclaration: checkImport,
      ImportExpression: checkImport,
      Literal(node) {
        if (typeof node.value === 'string') checkDimensions(node, node.value);
      },
      TemplateLiteral(node) {
        let markup = '';
        for (const [index, quasi] of node.quasis.entries()) {
          const text = quasi.value.cooked ?? quasi.value.raw;
          checkDimensions(quasi, text);
          markup += text;
          const attribute = /\b(style|fill)\s*=\s*(?:"[^"]*|'[^']*)$/.exec(markup)?.[1];
          const expression = node.expressions[index];
          if (!attribute || !expression || callName(expression) === 'sanitizeHexColor') continue;
          const raw = someNode(expression, sourceCode, child =>
            child.type === 'MemberExpression' && nameOf(child) === 'color'
            || child.type === 'Identifier' && (child.name === 'defColor' || attribute === 'fill' && child.name === 'civColor'));
          if (raw) report(expression, 'color');
        }
      },
      MemberExpression(node) {
        if (needsButtonStyle && (nameOf(node.object) === 'style' || nameOf(node) === 'cssText')) styleLines.add(node.loc.start.line);
      },
      CallExpression(node) {
        const name = callName(node);
        const objectAssign = name === 'assign' && nameOf(node.callee.object) === 'Object';
        if (needsButtonStyle) {
          if (name === 'createElement' && node.arguments[0]?.type === 'Literal' && node.arguments[0].value === 'button') buttons.push(node);
          if (name === 'createGameButton' || objectAssign) styleLines.add(node.loc.start.line);
        }
        if (isSprite && objectAssign && nameOf(node.arguments[0]) === 'window') report(node, 'globalSprite');
      },
      'ObjectExpression > Property'(node) {
        const value = node.value;
        const placeholder = value.type === 'ArrayExpression' && value.elements.length === 0
          || value.type === 'Literal' && (value.value === 0 || value.value === null);
        if (!placeholder) return;
        const following = sourceCode.getTokenAfter(node);
        if (following?.value === ',' && sourceCode.getCommentsAfter(following).some(comment =>
          comment.loc.start.line === following.loc.end.line && /^calculated\b/.test(comment.value.trim()))) report(node, 'placeholder');
      },
      'Program:exit'() {
        for (const node of buttons) {
          const line = node.loc.end.line;
          if (![...styleLines].some(styleLine => line <= styleLine && styleLine <= line + 8)) report(node, 'button');
        }
      },
    };
  },
};
