import type { ContextMap } from '../scripts/architecture/context-graph.mjs';
import type { CompiledModuleRule } from './module-rule-compiler.mjs';

export declare const DOMAIN_FILE_PATTERN: RegExp;
export declare function contextRules(map: Pick<ContextMap, 'contexts'>): CompiledModuleRule[];
