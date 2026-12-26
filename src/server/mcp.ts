import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { authenticateToken, extractBearerToken } from './auth.js';
import {
  addToCart,
  cancelOrder,
  CommerceError,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  viewCart
} from './commerce.js';
import type { UserProfile } from './guardrails.js';
import type { McpToolExecutor } from './agent.js';
import type { LlmToolDefinition } from './llm.js';

function okResult(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data
  };
}

function errorResult(err: unknown) {
  const payload =
    err instanceof CommerceError
      ? { error: err.code, message: err.message, details: err.details || null }
      : { error: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }]
  };
}

/**
 * Creates a per-user MCP server exposing the exact 8 Twiggy tools with typed Zod schemas
 * and code-enforced diet, allergen, open-status, and confirmation-id guardrails.
 */
export function createTwiggyMcpServer(user: UserProfile): McpServer {
  const server = new McpServer({
    name: 'twiggy-genie-mcp',
    version: '1.0.0'
  });

  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Restaurants',
      description:
        'Search restaurants in a city with filters for cuisine, dish/restaurant keyword, veg/Jain, max price, rating, max ETA, spice level, and open status. Automatically respects the user diet and allergens.',
      inputSchema: {
        city: z.string().optional().describe('City name (defaults to user profile city)'),
        cuisine: z.string().optional().describe('Cuisine filter, e.g. South Indian, Biryani, North Indian, Chinese, Desserts, Healthy, Street Food, Seafood'),
        query: z.string().optional().describe('Keyword search on restaurant name, cuisine, or dish name'),
        veg_only: z.boolean().optional().describe('Only vegetarian dishes'),
        jain_only: z.boolean().optional().describe('Only Jain-friendly dishes'),
        max_price: z.number().positive().optional().describe('Maximum dish price in INR'),
        min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating'),
        max_eta_minutes: z.number().positive().optional().describe('Maximum total delivery ETA in minutes'),
        min_spice: z.number().int().min(1).max(5).optional().describe('Minimum spice level (1-5)'),
        max_spice: z.number().int().min(1).max(5).optional().describe('Maximum spice level (1-5)'),
        open_only: z.boolean().optional().describe('Only open restaurants'),
        sort_by: z.enum(['rating', 'eta', 'price']).optional().describe('Sort criteria'),
        limit: z.number().int().min(1).max(50).optional().describe('Max number of restaurants to return')
      },
      outputSchema: z
        .object({
          city: z.string(),
          user_diet: z.string(),
          user_allergens: z.array(z.string()),
          count: z.number(),
          restaurants: z.array(z.record(z.unknown()))
        })
        .passthrough()
    },
    async (args) => {
      try {
        return okResult(searchRestaurants(user, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'get_menu',
    {
      title: 'Get Restaurant Menu',
      description:
        'Retrieve menu items for a restaurant ID (e.g. R001), including price, prep time, ETA, spice level, allergens, diet flags, and safety check for the authenticated user.',
      inputSchema: {
        restaurant_id: z.string().min(1).describe('Restaurant ID, e.g. R001'),
        query: z.string().optional().describe('Filter dishes by name'),
        veg_type: z.enum(['veg', 'egg', 'nonveg']).optional().describe('Filter by dish veg_type'),
        jain_only: z.boolean().optional().describe('Only Jain-friendly dishes'),
        max_price: z.number().positive().optional().describe('Maximum dish price in INR'),
        min_spice: z.number().int().min(1).max(5).optional().describe('Minimum spice level (1-5)'),
        max_spice: z.number().int().min(1).max(5).optional().describe('Maximum spice level (1-5)'),
        safe_only: z.boolean().optional().describe('If true, return only dishes safe for user diet and allergens')
      },
      outputSchema: z
        .object({
          restaurant: z.record(z.unknown()),
          total_dishes: z.number(),
          dishes: z.array(z.record(z.unknown()))
        })
        .passthrough()
    },
    async (args) => {
      try {
        return okResult(getMenu(user, args.restaurant_id, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'add_to_cart',
    {
      title: 'Add or Update Cart Item',
      description:
        'Add a dish (e.g. D0001) to the authenticated user cart or update its quantity. Enforces closed-restaurant, diet, and allergen guardrails in code. Pass mode="set" and quantity=0 to remove an item.',
      inputSchema: {
        dish_id: z.string().min(1).describe('Dish ID, e.g. D0001'),
        quantity: z.number().int().min(0).max(50).optional().describe('Quantity (default 1; 0 with mode="set" removes item)'),
        mode: z.enum(['add', 'set']).optional().describe('"add" increments quantity (default), "set" sets exact quantity'),
        replace_cart: z.boolean().optional().describe('If true, replaces cart if it contains items from another restaurant')
      },
      outputSchema: z
        .object({
          empty: z.boolean(),
          items: z.array(z.record(z.unknown())),
          item_count: z.number(),
          total: z.number()
        })
        .passthrough()
    },
    async (args) => {
      try {
        return okResult(addToCart(user, args) as unknown as Record<string, unknown>);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'view_cart',
    {
      title: 'View Cart',
      description: 'View the current items, total, ETA, and confirmation warnings in the user cart.',
      inputSchema: {},
      outputSchema: z
        .object({
          empty: z.boolean(),
          items: z.array(z.record(z.unknown())),
          item_count: z.number(),
          total: z.number()
        })
        .passthrough()
    },
    async () => {
      try {
        return okResult(viewCart(user) as unknown as Record<string, unknown>);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'preview_order',
    {
      title: 'Preview Order',
      description:
        'Validate cart items, restaurant open status, guardrails, and delivery address, returning a time-limited confirmation_id required by place_order.',
      inputSchema: {
        delivery_address: z.string().optional().describe('Optional delivery address override provided by user')
      },
      outputSchema: z
        .object({
          confirmation_id: z.string(),
          expires_at: z.string(),
          total: z.number(),
          requires_high_value_reconfirm: z.boolean()
        })
        .passthrough()
    },
    async (args) => {
      try {
        return okResult(previewOrder(user, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'place_order',
    {
      title: 'Place Order',
      description:
        'Place an order using a valid, unexpired confirmation_id returned by preview_order. Orders above ₹2,000 require high_value_confirmed=true after explicit user re-confirmation.',
      inputSchema: {
        confirmation_id: z.string().min(1).describe('Confirmation ID obtained from preview_order'),
        high_value_confirmed: z
          .boolean()
          .optional()
          .describe('Must be true when order total exceeds ₹2,000 after second explicit user confirmation')
      },
      outputSchema: z
        .object({
          order_id: z.string(),
          status: z.string(),
          total: z.number(),
          eta_minutes: z.number()
        })
        .passthrough()
    },
    async (args) => {
      try {
        return okResult(placeOrder(user, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'track_order',
    {
      title: 'Track Order',
      description:
        'Track status and timeline of an order for the authenticated user (defaults to latest order if order_id is omitted).',
      inputSchema: {
        order_id: z.string().optional().describe('Order ID to track (defaults to latest order)')
      },
      outputSchema: z
        .object({
          order_id: z.string(),
          status: z.string(),
          total: z.number(),
          timeline: z.array(z.record(z.unknown()))
        })
        .passthrough()
    },
    async (args) => {
      try {
        return okResult(trackOrder(user, args.order_id));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel Order',
      description: 'Cancel an active order owned by the authenticated user before it goes out for delivery.',
      inputSchema: {
        order_id: z.string().min(1).describe('Order ID to cancel'),
        reason: z.string().optional().describe('Optional cancellation reason')
      },
      outputSchema: z
        .object({
          order_id: z.string(),
          status: z.string()
        })
        .passthrough()
    },
    async (args) => {
      try {
        return okResult(cancelOrder(user, args.order_id, args.reason));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}

interface ActiveMcpSession {
  userId: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastUsed: number;
}

const activeSessions = new Map<string, ActiveMcpSession>();

// Sweep stale MCP sessions periodically
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [sid, session] of activeSessions.entries()) {
    if (session.lastUsed < cutoff) {
      activeSessions.delete(sid);
      session.transport.close().catch(() => {});
      session.server.close().catch(() => {});
    }
  }
}, 5 * 60 * 1000).unref();

export async function handleMcpHttpRequest(req: Request, res: Response): Promise<void> {
  const token = extractBearerToken(req);
  const user = authenticateToken(token);
  if (!user) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized: valid Bearer token required on /mcp' },
      id: null
    });
    return;
  }

  const sessionIdHeader = req.headers['mcp-session-id'];
  const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader.trim() : undefined;

  // Normalize Accept header on POST so strict HTTP/eval scripts sending only application/json succeed
  const clientWantedSse = String(req.headers.accept || '').includes('text/event-stream');
  if (req.method === 'POST') {
    const accept = String(req.headers.accept || '');
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      req.headers.accept = 'application/json, text/event-stream';
    }
  }

  if (sessionId) {
    const existing = activeSessions.get(sessionId);
    if (!existing) {
      res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'MCP session not found' },
        id: null
      });
      return;
    }
    if (existing.userId !== user.id) {
      res.status(403).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session does not belong to authenticated user' },
        id: null
      });
      return;
    }
    existing.lastUsed = Date.now();
    await existing.transport.handleRequest(req, res, req.body);
    return;
  }

  if (req.method === 'POST' && isInitializeRequest(req.body)) {
    const server = createTwiggyMcpServer(user);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: !clientWantedSse,
      onsessioninitialized: (newSid) => {
        activeSessions.set(newSid, {
          userId: user.id,
          server,
          transport,
          lastUsed: Date.now()
        });
      },
      onsessionclosed: (closedSid) => {
        activeSessions.delete(closedSid);
      }
    });

    transport.onclose = () => {
      if (transport.sessionId) {
        activeSessions.delete(transport.sessionId);
      }
    };

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    return;
  }

  // Stateless fallback for single-request JSON-RPC POSTs without Mcp-Session-Id
  if (req.method === 'POST') {
    const server = createTwiggyMcpServer(user);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    return;
  }

  res.status(400).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Bad Request: Mcp-Session-Id header required for GET/DELETE' },
    id: null
  });
}

/**
 * Connects an official MCP Client to createTwiggyMcpServer over InMemoryTransport
 * so the Genie web agent speaks the exact MCP protocol and tool contracts.
 */
export async function createInProcessMcpExecutor(user: UserProfile): Promise<McpToolExecutor> {
  const server = createTwiggyMcpServer(user);
  const client = new Client({ name: 'twiggy-genie-web-agent', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    async listToolDefinitions(): Promise<LlmToolDefinition[]> {
      const listed = await client.listTools();
      return listed.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} }
        }
      }));
    },

    async callTool(name: string, args: Record<string, unknown>) {
      const res = await client.callTool({ name, arguments: args });
      const textParts = Array.isArray(res.content)
        ? res.content
            .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
            .map((c) => c.text)
        : [];
      const text = textParts.join('\n');
      let parsed: unknown = res.structuredContent ?? text;
      if (!res.structuredContent && text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { message: text };
        }
      }
      return {
        ok: !res.isError,
        data: parsed,
        text: text || JSON.stringify(parsed)
      };
    },

    async close() {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  };
}
