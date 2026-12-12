import { testPass } from "../support/pq-pass";
import { expect, it, vi } from 'vitest';
import { AGENT, io, USER } from './io';
import { routes } from './manifest';
import { invoke, routeSuite, type Route } from './suite';

const background = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('@vercel/functions', () => ({ waitUntil: (work: Promise<unknown>) => { background.push(work); } }));

function checkPassRedisCommands(route: Route) {
  it('moves the existing kill MGET ahead of sender checks with the same Redis command count', async () => {
    background.length = 0;
    io.fetch.mockResolvedValueOnce(Response.json({
      id: 'chatcmpl-edge', choices: [], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    }));
    const response = await invoke(route, 'POST', JSON.stringify({
      model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'edge' }],
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'chatcmpl-edge' });
    while (background.length) await Promise.all(background.splice(0));
    expect(io.fetch).toHaveBeenCalledTimes(1);
    const commands = io.redisCommands.map(({ via, command }) => `${via}:${command}`);
    // Captured with this transport fixture on 2ffa8061. Every command counts,
    // including commands sent inside a pipeline or transaction.
    expect(commands).toEqual([
      'direct:mget', 'direct:smembers',
      'direct:get', 'direct:get', 'direct:eval',
      'direct:exists', 'direct:eval',
      'direct:get', 'direct:get', 'direct:eval', 'direct:eval',
      'direct:mget', 'direct:smembers', 'direct:exists',
      'direct:get', 'direct:get', 'direct:eval',
      'direct:mget', 'direct:smembers', 'direct:exists', 'direct:eval',
      'direct:get', 'direct:get', 'direct:eval', 'direct:eval',
    ]);
    const killRead = ['killswitch:platform', `killswitch:tenant:${USER}`, `killswitch:loaded:${USER}`,
      `killswitch:passes-loaded:${USER}`, `passrev:${testPass.passportId}:${testPass.pid}`, `pass:${testPass.pid}`];
    expect(io.redisCommands.filter(({ command }) => command === 'mget').map(({ args }) => args))
      .toEqual([killRead, killRead, killRead]);
    expect(io.redisCommands).toContainEqual({ via: 'direct', command: 'exists', args: [`suspended:${AGENT}`] });
  });
}

for (const route of routes.filter(r => r.area === 'proxy')) {
  routeSuite(route, () => {
    if (route.path === '/api/v1/[provider]/[...path]') checkPassRedisCommands(route);
  });
}
