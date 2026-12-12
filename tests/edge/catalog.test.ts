/// <reference types="vite/client" />
import './io';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Route } from './suite';

// Curation removes the Cloud manifest. A glob includes it only when present,
// without making Core depend on a module that does not ship.
const manifests = import.meta.glob<{ routes: Route[] }>('./manifest*.ts', { eager: true });
const routes = Object.values(manifests).flatMap(manifest => manifest.routes);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : e.name === 'route.ts' ? [join(dir, e.name)] : []);
}
describe('edge inventory cannot silently lose a route or exported method', () => {
  it('covers every route in the cataloged API and agent evidence directories', () => {
    const actual = ['api/public/v1', 'api/auth', 'api/control/v1', 'api/verify', 'api/v1', 'agents'].flatMap(p => files(`app/${p}`)).map(p => p.slice(3, -9)).sort();
    expect(routes.map(r => r.path).sort()).toEqual(actual);
  });
  it.each(routes)('$path manifest matches runtime exports', async route => {
    const mod = await route.load();
    const exported = Object.keys(mod).filter(m => /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(m));
    expect([...route.methods].sort()).toEqual(exported.sort());
  });
});
