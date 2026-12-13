export interface PathGroup {
  name: string;
  path: string[];
  pathNot: string[];
}

export interface Layer extends PathGroup {
  rank: number;
}

export declare const ADAPTER_GROUPS: readonly PathGroup[];
export declare const LAYERS: readonly Layer[];
export declare const SOURCE_FILE_PATTERN: RegExp;
export declare const EXCLUDED_SOURCE_PATTERN: RegExp;
export declare function isInGroup(group: Pick<PathGroup, 'path' | 'pathNot'>, file: string): boolean;
export declare function layersOf(file: string): string[];
export declare function adapterGroupsOf(file: string): string[];
