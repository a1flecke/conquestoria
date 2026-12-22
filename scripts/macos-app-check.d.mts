export function packagingInputs(root: string): Record<string, string>;
export function checkMacosApp(options: {
  root: string;
  platform?: string;
  force?: boolean;
  build?: (root: string, target: string) => Promise<string | null>;
  log?: (message: string) => void;
}): Promise<number>;
