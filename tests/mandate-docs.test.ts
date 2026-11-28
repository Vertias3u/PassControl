import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { it, expect } from 'vitest';
const require = createRequire(import.meta.url);
it('publishes typed public check/lookup and signed request requirements', () => {
    const spec = require('yaml').parse(readFileSync('openapi.yaml', 'utf8'));
    for (const [path, verb] of [['/api/public/v1/mandates/{id}', 'get'], ['/api/public/v1/mandates/{id}/check', 'post']] as const)
        expect(spec.paths[path][verb].security).toEqual([]);
    expect(spec.components.schemas.MandateCheckBody.required).toEqual(['request', 'act', 'commit']);
    expect(spec.components.schemas.MandateSignedRequest.properties.headers.required).toContain('Agent-Token');
    const docs = readFileSync('docs/public-api-v1.md', 'utf8');
    for (const s of ['passcontrol-mandate', 'seenNonce', 'Agent-Token', 'PassControl-Act', 'general_not_built', 'cannot_count', 'subscription'])
        expect(docs).toContain(s);
});
