import { Router, type Request, type Response } from 'express';
import {
  AuthError,
  createEvalToken,
  loginUser,
  registerUser,
  requireAuthUser,
  updateUserProfile
} from '../auth.js';
import {
  addGroupOrderItem,
  addToCart,
  cancelOrder,
  clearCart,
  CommerceError,
  createGroupOrder,
  getGroupOrder,
  getMenu,
  getUserPreferences,
  importGroupOrderIntoHostCart,
  listOrders,
  orderEventsBus,
  placeOrder,
  previewOrder,
  reconcileOrderLifecycle,
  searchRestaurants,
  trackOrder,
  viewCart
} from '../commerce.js';
import { CITIES, getTimeOfDayContext, resolveCity } from '../config.js';
import { resolveActiveLlmConfig } from '../llm.js';
import { createInProcessMcpExecutor } from '../mcp.js';
import { getChatSession, runGenieTurn } from '../agent.js';

export const apiRouter = Router();

function handleError(res: Response, err: unknown) {
  if (err instanceof AuthError || err instanceof CommerceError) {
    res.status(err.status).json({
      error: err.code,
      message: err.message,
      details: err instanceof CommerceError ? err.details : undefined
    });
    return;
  }
  const msg = err instanceof Error ? err.message : 'Unexpected server error';
  res.status(500).json({ error: 'INTERNAL_ERROR', message: msg });
}

apiRouter.get('/health', (_req: Request, res: Response) => {
  const llm = resolveActiveLlmConfig();
  res.json({
    ok: true,
    service: 'twiggy-genie',
    llm_provider: llm ? llm.provider : 'heuristic',
    llm_model: llm ? llm.model : 'deterministic-mcp-planner',
    timestamp: new Date().toISOString()
  });
});

// Required Automated Eval Contract: POST /api/eval/token
apiRouter.post('/eval/token', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as {
      diet?: string;
      allergens?: string[];
      city?: string;
      budget?: number;
      address?: string;
      name?: string;
    };
    const result = createEvalToken(body);
    res.status(200).json({
      token: result.token,
      user: result.user
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Auth endpoints
apiRouter.post('/auth/register', (req: Request, res: Response) => {
  try {
    const result = registerUser(req.body || {});
    res.status(201).json(result);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/auth/login', (req: Request, res: Response) => {
  try {
    const { email, password } = (req.body || {}) as { email?: string; password?: string };
    const result = loginUser(email || '', password || '');
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/auth/me', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    res.json({ user });
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.patch('/profile', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const updated = updateUserProfile(user.id, req.body || {});
    res.json({ user: updated });
  } catch (err) {
    handleError(res, err);
  }
});

// Contextual preferences + time/weather suggestions
apiRouter.get('/context', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const cityInfo = resolveCity(user.city);
    const timeContext = getTimeOfDayContext();
    const preferences = getUserPreferences(user.id);
    const llm = resolveActiveLlmConfig();
    res.json({
      cities: Object.values(CITIES).map((c) => c.name),
      city_weather: {
        city: cityInfo.name,
        summary: cityInfo.weatherSummary,
        suggestion: cityInfo.weatherCue
      },
      time_of_day: timeContext,
      preferences,
      llm: {
        provider: llm ? llm.provider : 'heuristic',
        model: llm ? llm.model : 'deterministic-mcp-planner'
      }
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Commerce API: Restaurants & Menus
apiRouter.get('/restaurants', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query;
    const result = searchRestaurants(user, {
      city: typeof q.city === 'string' ? q.city : undefined,
      cuisine: typeof q.cuisine === 'string' ? q.cuisine : undefined,
      query: typeof q.query === 'string' ? q.query : undefined,
      veg_only: q.veg_only === 'true',
      jain_only: q.jain_only === 'true',
      open_only: q.open_only === 'true',
      max_price: q.max_price ? Number(q.max_price) : undefined,
      min_rating: q.min_rating ? Number(q.min_rating) : undefined,
      max_eta_minutes: q.max_eta_minutes ? Number(q.max_eta_minutes) : undefined,
      min_spice: q.min_spice ? Number(q.min_spice) : undefined,
      max_spice: q.max_spice ? Number(q.max_spice) : undefined,
      sort_by: q.sort_by === 'eta' || q.sort_by === 'price' ? q.sort_by : 'rating',
      limit: q.limit ? Number(q.limit) : 20
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/restaurants/:id/menu', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query;
    const result = getMenu(user, String(req.params.id), {
      query: typeof q.query === 'string' ? q.query : undefined,
      veg_type:
        q.veg_type === 'veg' || q.veg_type === 'egg' || q.veg_type === 'nonveg'
          ? q.veg_type
          : undefined,
      jain_only: q.jain_only === 'true',
      safe_only: q.safe_only === 'true',
      max_price: q.max_price ? Number(q.max_price) : undefined,
      min_spice: q.min_spice ? Number(q.min_spice) : undefined,
      max_spice: q.max_spice ? Number(q.max_spice) : undefined
    });
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

// Cart endpoints
apiRouter.get('/cart', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    res.json(viewCart(user));
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/cart/items', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const cart = addToCart(user, req.body || {});
    res.json(cart);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.delete('/cart', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    res.json(clearCart(user));
  } catch (err) {
    handleError(res, err);
  }
});

// Orders & Live SSE stream
apiRouter.post('/orders/preview', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    res.json(previewOrder(user, req.body || {}));
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/orders', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const order = placeOrder(user, req.body || {});
    res.status(201).json(order);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/orders', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    res.json({ orders: listOrders(user) });
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/orders/:id', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    res.json(trackOrder(user, String(req.params.id)));
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/orders/:id/cancel', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const reason = (req.body as { reason?: string } | undefined)?.reason;
    res.json(cancelOrder(user, String(req.params.id), reason));
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/orders/:id/stream', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const orderId = String(req.params.id);
    const initial = trackOrder(user, orderId);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (payload: unknown) => {
      res.write(`event: order_update\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    sendEvent(initial);

    const onUpdate = (updated: unknown) => {
      sendEvent(updated);
    };

    orderEventsBus.on(`order:${orderId}`, onUpdate);

    const ticker = setInterval(() => {
      reconcileOrderLifecycle(orderId);
      try {
        const latest = trackOrder(user, orderId);
        sendEvent(latest);
        if (latest.status === 'DELIVERED' || latest.status === 'CANCELLED') {
          clearInterval(ticker);
        }
      } catch {
        clearInterval(ticker);
      }
    }, 3000);

    req.on('close', () => {
      clearInterval(ticker);
      orderEventsBus.off(`order:${orderId}`, onUpdate);
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Group Order Bonus endpoints
apiRouter.post('/group-orders', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const { restaurant_id } = (req.body || {}) as { restaurant_id?: string };
    res.status(201).json(createGroupOrder(user, restaurant_id));
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/group-orders/:code', (req: Request, res: Response) => {
  try {
    res.json(getGroupOrder(String(req.params.code)));
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/group-orders/:code/items', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as { added_by?: string; dish_id?: string; quantity?: number };
    const updated = addGroupOrderItem(String(req.params.code), {
      added_by: body.added_by || 'Friend',
      dish_id: body.dish_id || '',
      quantity: body.quantity
    });
    res.json(updated);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/group-orders/:code/checkout', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const cart = importGroupOrderIntoHostCart(user, String(req.params.code));
    res.json(cart);
  } catch (err) {
    handleError(res, err);
  }
});

// Genie Agent Chat (supports both JSON and SSE streaming when stream=true or Accept: text/event-stream)
apiRouter.get('/chat/:sessionId', (req: Request, res: Response) => {
  try {
    const user = requireAuthUser(req);
    const session = getChatSession(user.id, String(req.params.sessionId));
    if (!session) {
      res.status(404).json({ error: 'SESSION_NOT_FOUND', message: 'Chat session not found' });
      return;
    }
    res.json(session);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/chat', async (req: Request, res: Response) => {
  let user;
  try {
    user = requireAuthUser(req);
  } catch (err) {
    handleError(res, err);
    return;
  }

  const body = (req.body || {}) as { message?: string; session_id?: string; stream?: boolean };
  if (!body.message || !body.message.trim()) {
    res.status(400).json({ error: 'EMPTY_MESSAGE', message: 'message is required.' });
    return;
  }

  const wantsStream =
    body.stream === true || String(req.headers.accept || '').includes('text/event-stream');

  const executor = await createInProcessMcpExecutor(user);
  try {
    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const writeSse = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const result = await runGenieTurn(
        user,
        { message: body.message, session_id: body.session_id },
        executor,
        {
          onStatus: (msg) => writeSse('status', { message: msg }),
          onToolStart: (tool, args) => writeSse('tool_start', { tool, args }),
          onToolEnd: (trace) => writeSse('tool_end', trace),
          onToken: (chunk) => writeSse('token', { chunk })
        }
      );

      writeSse('done', result);
      res.end();
      return;
    }

    const result = await runGenieTurn(
      user,
      { message: body.message, session_id: body.session_id },
      executor
    );
    res.json(result);
  } catch (err) {
    if (wantsStream && res.headersSent) {
      res.write(
        `event: error\ndata: ${JSON.stringify({
          error: 'CHAT_ERROR',
          message: err instanceof Error ? err.message : String(err)
        })}\n\n`
      );
      res.end();
      return;
    }
    handleError(res, err);
  } finally {
    await executor.close();
  }
});
