export type ModuleMatcher = string | readonly string[];

export type ModuleRule =
  | { id: string; why: string; kind: 'forbidden-import'; from: ModuleMatcher; to: ModuleMatcher }
  | { id: string; why: string; kind: 'acyclic-group'; members: ModuleMatcher }
  | { id: string; why: string; kind: 'only-imported-by'; target: ModuleMatcher; importers: readonly string[]; pendingImporters?: readonly string[] }
  | { id: string; why: string; kind: 'allowed-imports'; from: ModuleMatcher; allowed: readonly string[]; pendingAllowed?: readonly string[] };

export declare const MODULE_RULES: readonly ModuleRule[];
