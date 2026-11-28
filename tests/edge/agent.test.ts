import { routes } from './manifest';
import { routeSuite } from './suite';

for (const route of routes.filter(r => r.area === 'agent')) routeSuite(route);
