import ts from 'typescript';
import {
  callerName,
  classifyGameStateCarrier,
  enclosingFunction,
  isGameStateType,
  unwrap,
} from './shared.mjs';

const PRIVILEGED_AREAS = new Set(['ui', 'renderer', 'ai']);

const VIEWER_GUARD_HELPERS = new Set([
  'perceiveLocally',
  'getVisibleUnitsForPlayer',
  'projectUnitForPlayer',
  'isVisible',
  'getVisibility',
  'canInspectCityForViewer',
  'getObservedUnitForViewer',
  'getOwnersWithVisibleTerritory',
  'hasCurrentVisibleEvidence',
  'shouldListMajorCivForViewer',
  'hasMetCivilization',
  'hasDiscoveredCity',
  'hasDiscoveredMinorCiv',
  'hasExploredCoord',
  'collectPerceivedCities',
  'collectPerceivedUnits',
  'getContactedCivIds',
  'getOwnUnits',
  'getTrustedLastSeenSnapshots',
  'isUnitConcealedFrom',
  'buildCombatPresentation',
  'buildCombatSpyIdentifications',
  'buildMovePresentationByViewer',
  'isTrustedObservedLastSeenTile',
  'getSubmarineRevealState',
  'hasPotentiallyConcealableForeignUnit',
]);

const GAMESTATE_PRIVILEGED_FIELDS = new Map([
  // units
  ['units', 'units'],
  // cities
  ['cities', 'cities'],
  // civilizations & world actors
  ['civilizations', 'civilizations'],
  ['minorCivs', 'civilizations'],
  ['barbarianCamps', 'civilizations'],
  ['barbarianCampPressure', 'civilizations'],
  ['pirates', 'civilizations'],
  ['pirateFleets', 'civilizations'],
  ['beasts', 'civilizations'],
  ['crisisForces', 'civilizations'],
  ['tribalVillages', 'civilizations'],
  ['stampedes', 'civilizations'],
  ['rogueElephantHosts', 'civilizations'],
  ['minorCivLeagues', 'civilizations'],
  ['minorCivCoalitions', 'civilizations'],
  // era & tech
  ['era', 'era'],
  // resources & economy
  ['materialReservesByCiv', 'resources'],
  ['commerceMarket', 'resources'],
  ['commercePermissions', 'resources'],
  ['marketplace', 'resources'],
  ['luxuryServiceByCiv', 'resources'],
  ['economyStatusByCiv', 'resources'],
  ['fuelConservationByCiv', 'resources'],
  // history & intel
  ['wars', 'history'],
  ['legendaryWonderHistory', 'history'],
  ['legendaryWonderIntel', 'history'],
  ['legendaryWonderProjects', 'history'],
  ['completedLegendaryWonders', 'history'],
  ['builtNationalProjects', 'history'],
  ['discoveredWonders', 'history'],
  ['wonderDiscoverers', 'history'],
  ['pendingEvents', 'history'],
  ['notificationLog', 'history'],
  ['freightVoyageReceipts', 'history'],
  ['legacyVictory', 'history'],
  ['grandContests', 'history'],
  ['worldRaces', 'history'],
  ['activeCrises', 'history'],
  ['activeEventChains', 'history'],
  // diplomacy & espionage
  ['embargoes', 'diplomacy'],
  ['defensiveLeagues', 'diplomacy'],
  ['pendingDiplomacyRequests', 'diplomacy'],
  ['borderConfrontations', 'diplomacy'],
  ['espionage', 'diplomacy'],
  ['dominationIntel', 'diplomacy'],
  // combat / death / vision caches
  ['reconReveals', 'combat-death-cache'],
  ['patrolReveals', 'combat-death-cache'],
  ['territoryFrontiers', 'combat-death-cache'],
  ['map', 'combat-death-cache'],
]);

const SUBMODEL_PRIVILEGED_FIELDS = new Map([
  ['Civilization.era', 'era'],
  ['Civilization.techs', 'era'],
  ['Civilization.researching', 'era'],
  ['Civilization.researchQueue', 'era'],
  ['Civilization.gold', 'resources'],
  ['Civilization.atWarWith', 'diplomacy'],
  ['Civilization.treaties', 'diplomacy'],
  ['Civilization.diplomacy', 'diplomacy'],
  ['Civilization.generalHistory', 'history'],
  ['Civilization.visibility', 'combat-death-cache'],
  ['HexTile.resource', 'resources'],
  ['HexTile.lastSeen', 'combat-death-cache'],
]);

const DERIVED_TOTAL_METHODS = new Set(['values', 'keys', 'entries']);

function functionGuardsInBody(fn) {
  const guards = new Set();
  if (!fn?.body) return guards;
  const walk = (node) => {
    if (node !== fn && ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : undefined;
      if (callee && VIEWER_GUARD_HELPERS.has(callee)) guards.add(callee);
    }
    ts.forEachChild(node, walk);
  };
  walk(fn.body);
  return guards;
}

function functionNameForDecl(fn, source) {
  if (fn.name) return fn.name.getText(source);
  if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name.getText(source);
  }
  if (ts.isPropertyAssignment(fn.parent) && fn.parent.name) {
    return fn.parent.name.getText(source);
  }
  const { line } = source.getLineAndCharacterOfPosition(fn.getStart(source));
  return `<anonymous@${line + 1}>`;
}

export function scanPrivilegedReads(program, files, modelSymbols, gameStateSymbols, collector) {
  const checker = program.getTypeChecker();

  for (const { sf, path, area } of files) {
    if (!PRIVILEGED_AREAS.has(area)) continue;

    const fnGuards = new Map();
    const getGuards = (fn) => {
      if (!fn) return new Set();
      if (!fnGuards.has(fn)) fnGuards.set(fn, functionGuardsInBody(fn));
      return fnGuards.get(fn);
    };

    const recordedClosureCaptures = new Set();

    const visit = (node) => {
      // 1. Functions receiving raw GameState directly or via props/ports
      if (ts.isFunctionLike(node) && node.body) {
        let bestKind;
        let paramLabel;
        for (const param of node.parameters) {
          const pType = checker.getTypeAtLocation(param);
          const kind = classifyGameStateCarrier(checker, pType, gameStateSymbols);
          if (kind === 'direct-param') {
            bestKind = 'direct-param';
            paramLabel = param.name.getText(sf);
            break;
          }
          if (kind === 'props-or-port' && !bestKind) {
            bestKind = 'props-or-port';
            paramLabel = param.name.getText(sf);
          }
        }
        if (bestKind) {
          const fnName = functionNameForDecl(node, sf);
          collector.addAtNode(sf, path, area, node, {
            category: 'raw-state-receiver',
            symbol: 'GameState',
            expression: `${fnName}(${paramLabel})`,
            caller: fnName,
            disposition: bestKind,
            reason: bestKind === 'direct-param'
              ? `Function in ${area} accepts raw GameState parameter "${paramLabel}".`
              : `Function in ${area} receives raw GameState through props/port parameter "${paramLabel}".`,
          });
        }
      }

      // 2. Closure capture of an outer GameState variable inside a nested function
      if (ts.isIdentifier(node)) {
        const sym = checker.getSymbolAtLocation(node);
        const decl = sym?.valueDeclaration;
        if (decl && decl.getSourceFile() === sf) {
          const identType = checker.getTypeAtLocation(node);
          if (isGameStateType(identType, gameStateSymbols)) {
            const useFn = enclosingFunction(node);
            const declFn = enclosingFunction(decl);
            if (useFn && useFn !== declFn && !useFn.parameters.some(p => p === decl)) {
              // Ensure useFn does not itself take a direct GameState param
              const ownsDirect = useFn.parameters.some(p => isGameStateType(checker.getTypeAtLocation(p), gameStateSymbols));
              if (!ownsDirect && !recordedClosureCaptures.has(useFn)) {
                recordedClosureCaptures.add(useFn);
                const fnName = functionNameForDecl(useFn, sf);
                collector.addAtNode(sf, path, area, useFn, {
                  category: 'raw-state-receiver',
                  symbol: 'GameState',
                  expression: `${fnName} captures ${node.text}`,
                  caller: fnName,
                  disposition: 'closure-capture',
                  reason: `Nested function in ${area} captures outer raw GameState identifier "${node.text}".`,
                });
              }
            }
          }
        }
      }

      // 3. Privileged reads of GameState / Civilization / HexTile fields & derived totals
      if (ts.isPropertyAccessExpression(node)) {
        const recvType = checker.getTypeAtLocation(node.expression);
        const propName = node.name.text;
        let domain;
        let symbolName;

        if (isGameStateType(recvType, gameStateSymbols)) {
          domain = GAMESTATE_PRIVILEGED_FIELDS.get(propName);
          if (domain) symbolName = `GameState.${propName}`;
        } else {
          const recvModel = modelSymbols.get(recvType.aliasSymbol) ?? modelSymbols.get(recvType.getSymbol());
          if (recvModel) {
            const key = `${recvModel}.${propName}`;
            domain = SUBMODEL_PRIVILEGED_FIELDS.get(key);
            if (domain) symbolName = key;
          }
        }

        if (domain && symbolName) {
          // Check if wrapped in Object.values/keys/entries for derived totals
          const parentCall = node.parent && ts.isCallExpression(node.parent) ? node.parent : undefined;
          let finalDomain = domain;
          if (
            parentCall
            && ts.isPropertyAccessExpression(parentCall.expression)
            && parentCall.expression.expression.getText(sf) === 'Object'
            && DERIVED_TOTAL_METHODS.has(parentCall.expression.name.text)
          ) {
            finalDomain = `${domain}|derived-totals`;
          }

          // Check if directly passed as argument to a viewer guard or inside a function calling a viewer guard
          const fn = enclosingFunction(node);
          const guards = getGuards(fn);
          const guardList = [...guards].sort();
          const isGuarded = guardList.length > 0;
          collector.addAtNode(sf, path, area, node, {
            category: 'privileged-read',
            symbol: symbolName,
            caller: callerName(node, sf),
            disposition: isGuarded ? 'guarded-read' : 'unguarded-privileged-read',
            reason: isGuarded
              ? `Reads ${finalDomain} in ${area}; enclosing function calls viewer guard(s): ${guardList.join(', ')}.`
              : `Reads ${finalDomain} directly from raw state in ${area} without a recognized viewer guard in scope.`,
          });
        }
      }

      // 4. Destructured privileged reads from GameState: const { units, cities } = state
      if (ts.isBindingElement(node) && !node.dotDotDotToken && ts.isObjectBindingPattern(node.parent)) {
        const propName = node.propertyName
          ? (ts.isIdentifier(node.propertyName) ? node.propertyName.text : undefined)
          : (ts.isIdentifier(node.name) ? node.name.text : undefined);
        const owner = node.parent.parent;
        if (propName && ts.isVariableDeclaration(owner) && owner.initializer) {
          const initType = checker.getTypeAtLocation(unwrap(owner.initializer));
          if (isGameStateType(initType, gameStateSymbols)) {
            const domain = GAMESTATE_PRIVILEGED_FIELDS.get(propName);
            if (domain) {
              const fn = enclosingFunction(node);
              const guardList = [...getGuards(fn)].sort();
              const isGuarded = guardList.length > 0;
              collector.addAtNode(sf, path, area, node, {
                category: 'privileged-read',
                symbol: `GameState.${propName}`,
                caller: callerName(node, sf),
                disposition: isGuarded ? 'guarded-read' : 'unguarded-privileged-read',
                reason: isGuarded
                  ? `Destructures ${domain} in ${area}; enclosing function calls viewer guard(s): ${guardList.join(', ')}.`
                  : `Destructures ${domain} directly from raw GameState in ${area} without a recognized viewer guard in scope.`,
              });
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }
}
