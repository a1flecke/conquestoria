import { defineConfig } from 'eslint/config';
import noUnsanitized from 'eslint-plugin-no-unsanitized';
import tseslint from 'typescript-eslint';
import { adapterCommands } from './scripts/lint/adapter-commands.mjs';
import { aiShiftLeft } from './scripts/lint/ai-shift-left.mjs';
import { noUnseededRandom } from './scripts/lint/no-unseeded-random.mjs';
import { simulationBoundary } from './scripts/lint/simulation-boundary.mjs';
import { simulationSeeds } from './scripts/lint/simulation-seeds.mjs';
import { sourceOwnership } from './scripts/lint/source-ownership.mjs';
import { sourcePresentation } from './scripts/lint/source-presentation.mjs';
import { sourceTransitions } from './scripts/lint/source-transitions.mjs';

const doubleAssertion = {
  selector: ':matches(TSAsExpression, TSTypeAssertion)[expression.type=/^(TSAsExpression|TSTypeAssertion)$/][expression.typeAnnotation.type="TSUnknownKeyword"]',
  message: 'Use a type guard or a typed adapter instead of asserting through unknown.',
};

const htmlInterpolation = {
  selector: 'AssignmentExpression[left.property.name="innerHTML"] > TemplateLiteral.right[expressions.length>0], CallExpression[callee.property.name="insertAdjacentHTML"] > TemplateLiteral.arguments:nth-child(2)[expressions.length>0]',
  message: 'Build DOM nodes with textContent or createTextNode instead of interpolating HTML.',
};

// #2358: these each have one home. A second declaration is how ten copies of `compareIds` happened.
const sharedHelper = {
  selector: 'FunctionDeclaration[id.name=/^(appendText|canonicalMapCoord|capitalise|clamp|clampFinite|compareIds|copyCoord|countLabel|getPersonality|isFiniteCoord|isFiniteNumber|isNonNegativeInteger|isNonNegativeInt|isObject|isPlainRecord|isRecord|sameCoord|trustedSpriteMarkup)$/]',
  message: 'This helper already has one home: import it (src/kernel/*, or search for its declaration).',
};

// #2358: a refusal with a reason has one shape, `Result` in src/kernel/result.ts.
const handRolledResult = {
  selector: 'TSUnionType > TSTypeLiteral:has(TSPropertySignature[key.name="reason"]:not([optional=true])):has(TSPropertySignature[key.name="ok"] Literal[value=false])',
  message: 'Declare this with Result or Refused from @/kernel/result.',
};

// #2358: one record is replaced by one updater, so no caller can write a unit under another unit's id.
const handWrittenUnitWrite = {
  selector: 'Property[key.name="units"] > ObjectExpression[properties.length=2][properties.0.argument.property.name="units"][properties.1.computed=true]',
  message: 'Use withUnit(state, unit) from @/domain/civs.',
};
const handWrittenCityWrite = {
  selector: 'Property[key.name="cities"] > ObjectExpression[properties.length=2][properties.0.argument.property.name="cities"][properties.1.computed=true]',
  message: 'Use withCity(state, city) from @/domain/civs.',
};
const handWrittenCivWrite = {
  selector: 'Property[key.name="civilizations"] > ObjectExpression[properties.length=2][properties.0.argument.property.name="civilizations"][properties.1.computed=true]',
  message: 'Use withMajorCiv(state, civId, civ => next) from @/domain/civs.',
};
const genericCivLookup = {
  selector: 'CallExpression[callee.name=/^(requireIndex|entryOf)$/]:matches([arguments.0.property.name="civilizations"], [arguments.0.name="civilizations"])',
  message: 'Use requireMajorCiv(civilizations, id, context) or getMajorCiv(civilizations, id) from @/domain/civs.',
};

export default defineConfig([
  { ignores: ['**/.verification/**', '**/dist/**'] },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: './tsconfig.strict-index.json', tsconfigRootDir: import.meta.dirname },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'no-unsanitized': noUnsanitized,
      conquestoria: { rules: {
        'adapter-commands': adapterCommands,
        'ai-shift-left': aiShiftLeft,
        'no-unseeded-random': noUnseededRandom,
        'simulation-boundary': simulationBoundary,
        'simulation-seeds': simulationSeeds,
        'source-ownership': sourceOwnership,
        'source-presentation': sourcePresentation,
        'source-transitions': sourceTransitions,
      } },
    },
    linterOptions: { noInlineConfig: true },
    rules: {
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'error',
      '@typescript-eslint/ban-ts-comment': ['error', {
        'ts-expect-error': true,
        'ts-ignore': true,
        'ts-nocheck': true,
      }],
      'no-restricted-syntax': ['error', doubleAssertion, htmlInterpolation, sharedHelper, handRolledResult, handWrittenUnitWrite, handWrittenCityWrite, handWrittenCivWrite, genericCivLookup],
      'no-unsanitized/property': ['error', { escape: { methods: ['trustedSpriteMarkup'] } }],
      'no-unsanitized/method': 'error',
      'conquestoria/adapter-commands': 'error',
      'conquestoria/ai-shift-left': 'error',
      'conquestoria/no-unseeded-random': 'error',
      'conquestoria/simulation-boundary': 'error',
      'conquestoria/simulation-seeds': 'error',
      'conquestoria/source-ownership': 'error',
      'conquestoria/source-presentation': 'error',
      'conquestoria/source-transitions': 'error',
    },
  },
  {
    files: ['src/kernel/guards.ts', 'src/kernel/compare.ts', 'src/kernel/text.ts', 'src/kernel/hex-utils.ts', 'src/kernel/trusted-markup.ts', 'src/adapters/ui/dom-text.ts', 'src/engine/ai/ai-personality.ts'],
    rules: { 'no-restricted-syntax': ['error', doubleAssertion, htmlInterpolation, handRolledResult, handWrittenUnitWrite, handWrittenCityWrite, handWrittenCivWrite, genericCivLookup] },
  },
  {
    // #1995: the GameState invariant oracle inspects state that may break its own types (a corrupt save or a buggy
    // writer), so a guard the types call redundant is the check itself. Its roster checks read `owner` fields directly
    // to compare them with the rosters the ownership helpers trust.
    files: ['src/engine/state-invariants/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unnecessary-condition': 'off',
      'conquestoria/source-ownership': 'off',
    },
  },
  {
    // #2358: loading reads saves written by older versions (or edited by hand), so the current types do not describe
    // its input, and a guard they call redundant is what makes an old save load.
    files: ['src/engine/persistence/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unnecessary-condition': 'off',
      // A saved unit's own id is unchecked here, so a migration writes it back under the key it was read from.
      'no-restricted-syntax': ['error', doubleAssertion, htmlInterpolation, sharedHelper, handRolledResult],
    },
  },
  {
    files: ['unit-record.commands', 'city-record.commands', 'major-civ-record.commands', 'civilization-liveness.queries'].map((name) => `src/domain/civs/${name}.ts`),
    rules: { 'no-restricted-syntax': ['error', doubleAssertion, htmlInterpolation, sharedHelper, handRolledResult] },
  },
  {
    files: ['src/engine/ai/ai-production.ts'],
    rules: {
      'no-restricted-syntax': ['error', doubleAssertion, htmlInterpolation, sharedHelper, handRolledResult, handWrittenUnitWrite, handWrittenCityWrite, handWrittenCivWrite, genericCivLookup, {
        selector: 'BinaryExpression[operator=/^(===|!==|==|!=)$/] > Literal[value="warhead"]',
        message: 'Score buildings via the generic production rules instead of branching on the warhead ID.',
      }, {
        selector: 'CallExpression:matches([callee.property.name="includes"][callee.computed=false], [callee.property.value="includes"][callee.computed=true]) > MemberExpression.callee > ArrayExpression.object > Literal[value="warhead"]',
        message: 'Score buildings via the generic production rules instead of checking for the warhead ID.',
      }],
    },
  },
]);
