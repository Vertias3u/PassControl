export interface SkipSite {
  file: string; kind: string; line: number; code: string; title: string; fingerprint: string; scope?: string; reason?: string;
}
export interface ExpectedFailure { id: string; file: string; title: string; owner: string; disposition: string }
export interface SkipRegister { tree?: string; sites: SkipSite[]; expectedFailures: ExpectedFailure[] }
export function inventorySource(file: string, source: string): SkipSite[];
export function inventoryTree(root: string): SkipSite[];
export function checkInventory(root: string, register: SkipRegister): string[];
export function pruneRegister(root: string, register: SkipRegister): SkipRegister;
