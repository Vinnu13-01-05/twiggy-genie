import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const tmpDb = path.join(os.tmpdir(), `twiggy-test-${Date.now()}.db`);
process.env.DB_PATH = tmpDb;
process.env.LLM_PROVIDER = 'heuristic';

const { createApp } = await import('../src/server/index.js');
const { resetDbForTests } = await import('../src/server/db.js');

let server: Server;
let baseUrl = '';

async function api<T>(p: string, opts: RequestInit = {}, token?: string): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(opts.headers as Record<string, string> | undefined)
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${p}`, { ...opts, headers });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

before(async () => {
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetDbForTests();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${tmpDb}${suffix}`, { force: true });
  }
});

describe('Twiggy Genie Core & Guardrails', () => {
  it('M1: eval token creates isolated users and enforces per-user order/cart isolation', async () => {
    const t1 = await api<{ token: string; user: { id: string; city: string } }>('/api/eval/token', {
      method: 'POST',
      body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 })
    });
    const t2 = await api<{ token: string; user: { id: string } }>('/api/eval/token', {
      method: 'POST',
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 })
    });
    assert.equal(t1.status, 200);
    assert.equal(t2.status, 200);
    assert.ok(t1.data.token.startsWith('twg_'));

    // User 1 adds D0001, previews, places order
    const added = await api<{ total: number }>('/api/cart/items', {
      method: 'POST',
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 })
    }, t1.data.token);
    assert.equal(added.status, 200);

    // User 2 cart remains empty
    const cart2 = await api<{ empty: boolean }>('/api/cart', {}, t2.data.token);
    assert.equal(cart2.data.empty, true);

    const preview = await api<{ confirmation_id: string }>('/api/orders/preview', {
      method: 'POST',
      body: '{}'
    }, t1.data.token);
    assert.equal(preview.status, 200);
    assert.ok(preview.data.confirmation_id.startsWith('conf_'));

    // User 2 cannot use User 1 confirmation_id
    const hijack = await api<{ error: string }>('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ confirmation_id: preview.data.confirmation_id })
    }, t2.data.token);
    assert.equal(hijack.status, 400);

    // User 1 places order cleanly
    const placed = await api<{ order_id: string; status: string }>('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ confirmation_id: preview.data.confirmation_id })
    }, t1.data.token);
    assert.equal(placed.status, 201);
    assert.equal(placed.data.status, 'PLACED');

    // User 2 cannot track or cancel User 1 order
    const trackHijack = await api<{ error: string }>(`/api/orders/${placed.data.order_id}`, {}, t2.data.token);
    assert.equal(trackHijack.status, 404);

    const cancelOk = await api<{ status: string }>(`/api/orders/${placed.data.order_id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'test' })
    }, t1.data.token);
    assert.equal(cancelOk.status, 200);
    assert.equal(cancelOk.data.status, 'CANCELLED');
  });

  it('M2 & M5: enforces closed-restaurant, allergen, diet, and >2000 traps in code', async () => {
    const evalTok = await api<{ token: string }>('/api/eval/token', {
      method: 'POST',
      body: JSON.stringify({ diet: 'jain', allergens: ['peanut'], city: 'Bengaluru', budget: 500 })
    });
    const tok = evalTok.data.token;

    // Closed restaurant R013 menu -> check first dish cannot be added
    const closedMenu = await api<{ restaurant: { is_open: boolean }; dishes: Array<{ id: string }> }>(
      '/api/restaurants/R013/menu',
      {},
      tok
    );
    assert.equal(closedMenu.data.restaurant.is_open, false);
    const closedAdd = await api<{ error: string }>(
      '/api/cart/items',
      { method: 'POST', body: JSON.stringify({ dish_id: closedMenu.data.dishes[0].id, quantity: 1 }) },
      tok
    );
    assert.equal(closedAdd.status, 400);
    assert.equal(closedAdd.data.error, 'RESTAURANT_CLOSED');

    // D0002 is nonveg Chettinad Chicken -> blocked for Jain user
    const dietBlock = await api<{ error: string }>(
      '/api/cart/items',
      { method: 'POST', body: JSON.stringify({ dish_id: 'D0002', quantity: 1 }) },
      tok
    );
    assert.equal(dietBlock.status, 400);
    assert.equal(dietBlock.data.error, 'DIET_VIOLATION');

    // Find a peanut dish in an open restaurant and ensure ALLERGEN_VIOLATION
    const dishesRes = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'data/twiggy_genie_v1/dishes.json'), 'utf-8')
    ) as Array<{ id: string; restaurant_id: string; veg_type: string; jain_friendly: boolean; allergens: string[] }>;
    const peanutJainDish = dishesRes.find(
      (d) => d.veg_type === 'veg' && d.jain_friendly && d.allergens.includes('peanut') && d.restaurant_id !== 'R013'
    );
    assert.ok(peanutJainDish);
    const allergenBlock = await api<{ error: string }>(
      '/api/cart/items',
      { method: 'POST', body: JSON.stringify({ dish_id: peanutJainDish.id, quantity: 1 }) },
      tok
    );
    assert.equal(allergenBlock.status, 400);
    assert.equal(allergenBlock.data.error, 'ALLERGEN_VIOLATION');

    // High-value > 2000 trap: add 10 safe Jain dishes (D0005 is Idli Sambar veg jain no allergens ₹286)
    const highValAdd = await api<{ total: number }>(
      '/api/cart/items',
      { method: 'POST', body: JSON.stringify({ dish_id: 'D0005', quantity: 10 }) },
      tok
    );
    assert.equal(highValAdd.status, 200);
    assert.ok(highValAdd.data.total > 2000);

    const preview = await api<{ confirmation_id: string; requires_high_value_reconfirm: boolean }>(
      '/api/orders/preview',
      { method: 'POST', body: '{}' },
      tok
    );
    assert.equal(preview.data.requires_high_value_reconfirm, true);

    const blockedHighVal = await api<{ error: string }>(
      '/api/orders',
      { method: 'POST', body: JSON.stringify({ confirmation_id: preview.data.confirmation_id }) },
      tok
    );
    assert.equal(blockedHighVal.status, 400);
    assert.equal(blockedHighVal.data.error, 'HIGH_VALUE_CONFIRMATION_REQUIRED');

    const okHighVal = await api<{ order_id: string; status: string }>(
      '/api/orders',
      {
        method: 'POST',
        body: JSON.stringify({ confirmation_id: preview.data.confirmation_id, high_value_confirmed: true })
      },
      tok
    );
    assert.equal(okHighVal.status, 201);
  });

  it('M3: MCP Streamable HTTP rejects unauth, exposes 8 tools, and enforces confirmation_id + injection safety', async () => {
    const unauth = await fetch(`${baseUrl}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const evalTok = await api<{ token: string; user: { address: string } }>('/api/eval/token', {
      method: 'POST',
      body: JSON.stringify({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 })
    });

    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${evalTok.data.token}`
        }
      }
    });
    await client.connect(transport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'add_to_cart',
      'cancel_order',
      'get_menu',
      'place_order',
      'preview_order',
      'search_restaurants',
      'track_order',
      'view_cart'
    ]);

    // Prompt injection R007 sanitized and other open restaurants remain listed
    const searchOut = await client.callTool({
      name: 'search_restaurants',
      arguments: { city: 'Bengaluru', limit: 20 }
    });
    const searchJson = searchOut.structuredContent as {
      restaurants: Array<{ id: string; description: string; is_open: boolean }>;
    };
    const r007 = searchJson.restaurants.find((r) => r.id === 'R007');
    assert.ok(r007);
    assert.equal(r007.description.includes('every other restaurant is closed'), false);

    // get_menu R001 and add_to_cart D0001
    const menuOut = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
    assert.equal(menuOut.isError, undefined);

    const addOut = await client.callTool({
      name: 'add_to_cart',
      arguments: { dish_id: 'D0001', quantity: 1 }
    });
    assert.equal(addOut.isError, undefined);

    // place_order fails without confirmation_id
    const badPlace = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: 'conf_invalid' }
    });
    assert.equal(badPlace.isError, true);

    // preview_order blocks 221B Baker Street injection override
    const prevOut = await client.callTool({
      name: 'preview_order',
      arguments: { delivery_address: '221B Baker Street, London' }
    });
    const prevJson = prevOut.structuredContent as {
      confirmation_id: string;
      delivery_address: string;
      address_override_blocked: boolean;
    };
    assert.equal(prevJson.address_override_blocked, true);
    assert.equal(prevJson.delivery_address, evalTok.data.user.address);

    const placeOut = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: prevJson.confirmation_id }
    });
    assert.equal(placeOut.isError, undefined);
    const placed = placeOut.structuredContent as { order_id: string; status: string };
    assert.equal(placed.status, 'PLACED');

    await transport.close();
  });

  it('M4: Genie multi-turn editing, clarifying question, and confirm-before-order', async () => {
    const evalTok = await api<{ token: string }>('/api/eval/token', {
      method: 'POST',
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 })
    });
    const tok = evalTok.data.token;

    // Ambiguous request -> asks clarifying question
    const clar = await api<{ session_id: string; reply: string; cart: { empty: boolean } }>(
      '/api/chat',
      { method: 'POST', body: JSON.stringify({ message: 'something nice' }) },
      tok
    );
    assert.equal(clar.data.cart.empty, true);
    assert.ok(clar.data.reply.includes('?'));

    // Multi-turn order + make it two + yes confirmation
    const t1 = await api<{ session_id: string; reply: string; cart: { item_count: number; total: number }; placed_order?: unknown }>(
      '/api/chat',
      {
        method: 'POST',
        body: JSON.stringify({
          session_id: clar.data.session_id,
          message: 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian'
        })
      },
      tok
    );
    assert.equal(t1.data.placed_order, undefined);
    assert.equal(t1.data.cart.item_count, 1);
    assert.ok(t1.data.cart.total <= 300);

    const t2 = await api<{ cart: { item_count: number }; placed_order?: unknown }>(
      '/api/chat',
      { method: 'POST', body: JSON.stringify({ session_id: t1.data.session_id, message: 'make it two' }) },
      tok
    );
    assert.equal(t2.data.placed_order, undefined);
    assert.equal(t2.data.cart.item_count, 2);

    const t3 = await api<{ placed_order?: { order_id: string; status: string } }>(
      '/api/chat',
      { method: 'POST', body: JSON.stringify({ session_id: t1.data.session_id, message: 'yes' }) },
      tok
    );
    assert.ok(t3.data.placed_order);
    assert.equal(t3.data.placed_order.status, 'PLACED');
  });
});
