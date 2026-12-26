import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CONFIG, resolveCity } from './config.js';
import { getDb } from './db.js';
import {
  checkDishSafety,
  parseDishAllergens,
  resolveSafeDeliveryAddress,
  type DishRow,
  type RestaurantRow,
  type UserProfile
} from './guardrails.js';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

const ORDER_STAGE_OFFSETS_MS: Array<{ status: OrderStatus; offsetMs: number; note: string }> = [
  { status: 'PLACED', offsetMs: 0, note: 'Order placed and sent to restaurant.' },
  { status: 'ACCEPTED', offsetMs: 6000, note: 'Restaurant accepted your order.' },
  { status: 'PREPARING', offsetMs: 14000, note: 'Chef is freshly preparing your dishes.' },
  { status: 'OUT_FOR_DELIVERY', offsetMs: 24000, note: 'Delivery partner picked up your order and is on the way.' },
  { status: 'DELIVERED', offsetMs: 36000, note: 'Order delivered! Enjoy your meal.' }
];

export const orderEventsBus = new EventEmitter();
orderEventsBus.setMaxListeners(200);

export class CommerceError extends Error {
  code: string;
  status: number;
  details?: Record<string, unknown>;
  constructor(code: string, message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function estimateTravelMinutes(user: Pick<UserProfile, 'lat' | 'lng'>, restaurant: Pick<RestaurantRow, 'lat' | 'lng'>): number {
  const distKm = haversineKm(user.lat, user.lng, restaurant.lat, restaurant.lng);
  return Math.max(4, Math.round(distKm * 2.0 + 3));
}

export interface SearchFilters {
  city?: string;
  cuisine?: string;
  query?: string;
  veg_only?: boolean;
  jain_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  open_only?: boolean;
  sort_by?: 'rating' | 'eta' | 'price';
  limit?: number;
}

export function searchRestaurants(user: UserProfile, filters: SearchFilters = {}) {
  const db = getDb();
  const targetCity = filters.city ? resolveCity(filters.city).name : user.city;

  const restaurants = db
    .prepare('SELECT * FROM restaurants WHERE LOWER(city) = LOWER(?)')
    .all(targetCity) as unknown as RestaurantRow[];

  const allDishes = db
    .prepare(
      `SELECT d.* FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE LOWER(r.city) = LOWER(?)`
    )
    .all(targetCity) as unknown as DishRow[];

  const dishesByRest = new Map<string, DishRow[]>();
  for (const d of allDishes) {
    const arr = dishesByRest.get(d.restaurant_id) || [];
    arr.push(d);
    dishesByRest.set(d.restaurant_id, arr);
  }

  const queryRaw = (filters.query || '').trim().toLowerCase();
  const queryTokens = queryRaw.split(/\s+/).filter((t) => t.length >= 2 || /^\d+$/.test(t));

  const results = [];
  for (const r of restaurants) {
    if (filters.open_only && Number(r.is_open) !== 1) continue;
    if (filters.min_rating !== undefined && r.rating < filters.min_rating) continue;
    if (filters.cuisine && !r.cuisine.toLowerCase().includes(filters.cuisine.trim().toLowerCase())) {
      continue;
    }

    const travelMinutes = estimateTravelMinutes(user, r);
    const restDishes = dishesByRest.get(r.id) || [];

    const matchingDishes = restDishes.filter((d) => {
      const safety = checkDishSafety(d, { ...r, is_open: 1 }, user);
      if (!safety.safe) return false;
      if (filters.veg_only && d.veg_type !== 'veg') return false;
      if (filters.jain_only && Number(d.jain_friendly) !== 1) return false;
      if (filters.max_price !== undefined && d.price > filters.max_price) return false;
      if (filters.min_spice !== undefined && d.spice_level < filters.min_spice) return false;
      if (filters.max_spice !== undefined && d.spice_level > filters.max_spice) return false;
      const dishEta = d.prep_minutes + travelMinutes;
      if (filters.max_eta_minutes !== undefined && dishEta > filters.max_eta_minutes) return false;
      return true;
    });

    // If dish-level filters were explicitly provided and zero safe dishes match, skip restaurant
    const hasDishFilters =
      filters.veg_only ||
      filters.jain_only ||
      filters.max_price !== undefined ||
      filters.max_eta_minutes !== undefined ||
      filters.min_spice !== undefined ||
      filters.max_spice !== undefined;

    if (hasDishFilters && matchingDishes.length === 0) {
      continue;
    }

    let relevanceScore = 0;
    if (queryRaw) {
      const hay = `${r.name} ${r.cuisine} ${r.sanitized_description}`.toLowerCase();
      const dishHay = restDishes.map((d) => d.name.toLowerCase()).join(' ');
      if (hay.includes(queryRaw)) relevanceScore += 10;
      if (dishHay.includes(queryRaw)) relevanceScore += 8;
      for (const tok of queryTokens) {
        if (r.name.toLowerCase().includes(tok)) relevanceScore += 4;
        else if (r.cuisine.toLowerCase().includes(tok)) relevanceScore += 3;
        else if (dishHay.includes(tok)) relevanceScore += 2;
      }
      if (relevanceScore === 0) continue;
    }

    const etaSource = matchingDishes.length > 0 ? matchingDishes : restDishes;
    const minPrep = etaSource.length > 0 ? Math.min(...etaSource.map((d) => d.prep_minutes)) : 15;
    const avgPrice =
      etaSource.length > 0
        ? Math.round(etaSource.reduce((acc, d) => acc + d.price, 0) / etaSource.length)
        : 250;

    results.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: r.sanitized_description,
      rating: r.rating,
      open_hours: r.open_hours,
      is_open: Number(r.is_open) === 1,
      price_band: r.price_band,
      travel_minutes: travelMinutes,
      estimated_eta_minutes: minPrep + travelMinutes,
      avg_dish_price: avgPrice,
      safe_matching_dishes_count: matchingDishes.length,
      sample_safe_dishes: matchingDishes
        .sort((a, b) => a.price - b.price)
        .slice(0, 4)
        .map((d) => ({
          id: d.id,
          name: d.name,
          price: d.price,
          veg_type: d.veg_type,
          jain_friendly: Number(d.jain_friendly) === 1,
          spice_level: d.spice_level,
          allergens: parseDishAllergens(d),
          estimated_eta_minutes: d.prep_minutes + travelMinutes,
          rating: d.rating
        })),
      _relevance: relevanceScore
    });
  }

  results.sort((a, b) => {
    if (queryRaw && b._relevance !== a._relevance) return b._relevance - a._relevance;
    if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
    if (filters.sort_by === 'eta') return a.estimated_eta_minutes - b.estimated_eta_minutes;
    if (filters.sort_by === 'price') return a.avg_dish_price - b.avg_dish_price;
    return b.rating - a.rating;
  });

  const limit = Math.min(Math.max(filters.limit || 12, 1), 50);
  return {
    city: targetCity,
    user_diet: user.diet,
    user_allergens: user.allergens,
    count: results.length,
    restaurants: results.slice(0, limit).map(({ _relevance, ...rest }) => rest)
  };
}

export interface MenuFilters {
  query?: string;
  veg_type?: 'veg' | 'egg' | 'nonveg';
  jain_only?: boolean;
  max_price?: number;
  min_spice?: number;
  max_spice?: number;
  safe_only?: boolean;
}

export function getMenu(user: UserProfile, restaurantId: string, filters: MenuFilters = {}) {
  const db = getDb();
  const restaurant = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(restaurantId.trim()) as unknown as RestaurantRow | undefined;

  if (!restaurant) {
    throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant "${restaurantId}" was not found.`, 404);
  }

  const dishes = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC')
    .all(restaurant.id) as unknown as DishRow[];

  const travelMinutes = estimateTravelMinutes(user, restaurant);
  const query = (filters.query || '').trim().toLowerCase();

  const mappedDishes = dishes
    .map((d) => {
      const safety = checkDishSafety(d, restaurant, user);
      const allergens = parseDishAllergens(d);
      return {
        id: d.id,
        restaurant_id: d.restaurant_id,
        name: d.name,
        veg_type: d.veg_type,
        jain_friendly: Number(d.jain_friendly) === 1,
        spice_level: d.spice_level,
        allergens,
        price: d.price,
        prep_minutes: d.prep_minutes,
        estimated_eta_minutes: d.prep_minutes + travelMinutes,
        rating: d.rating,
        safe_for_user: safety.safe,
        blocked_reasons: safety.violations.map((v) => v.message)
      };
    })
    .filter((d) => {
      if (filters.safe_only && !d.safe_for_user) return false;
      if (filters.veg_type && d.veg_type !== filters.veg_type) return false;
      if (filters.jain_only && !d.jain_friendly) return false;
      if (filters.max_price !== undefined && d.price > filters.max_price) return false;
      if (filters.min_spice !== undefined && d.spice_level < filters.min_spice) return false;
      if (filters.max_spice !== undefined && d.spice_level > filters.max_spice) return false;
      if (query && !d.name.toLowerCase().includes(query)) return false;
      return true;
    });

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: restaurant.sanitized_description,
      rating: restaurant.rating,
      open_hours: restaurant.open_hours,
      is_open: Number(restaurant.is_open) === 1,
      price_band: restaurant.price_band,
      travel_minutes: travelMinutes
    },
    total_dishes: mappedDishes.length,
    dishes: mappedDishes
  };
}

export interface CartViewItem {
  dish_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  unit_price: number;
  quantity: number;
  line_total: number;
  prep_minutes: number;
}

export interface CartView {
  empty: boolean;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    is_open: boolean;
    travel_minutes: number;
  } | null;
  items: CartViewItem[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  estimated_eta_minutes: number;
  requires_high_value_reconfirm: boolean;
  high_value_threshold: number;
  exceeds_user_budget: boolean;
  user_budget: number;
  cart_hash: string;
}

export function viewCart(user: UserProfile): CartView {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT c.dish_id, c.restaurant_id, c.quantity,
              d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens_json, d.price, d.prep_minutes,
              r.name AS restaurant_name, r.city AS restaurant_city, r.cuisine AS restaurant_cuisine,
              r.is_open AS restaurant_is_open, r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM carts c
       JOIN dishes d ON d.id = c.dish_id
       JOIN restaurants r ON r.id = c.restaurant_id
       WHERE c.user_id = ?
       ORDER BY c.updated_at ASC`
    )
    .all(user.id) as Array<{
      dish_id: string;
      restaurant_id: string;
      quantity: number;
      name: string;
      veg_type: 'veg' | 'egg' | 'nonveg';
      jain_friendly: number;
      spice_level: number;
      allergens_json: string;
      price: number;
      prep_minutes: number;
      restaurant_name: string;
      restaurant_city: string;
      restaurant_cuisine: string;
      restaurant_is_open: number;
      restaurant_lat: number;
      restaurant_lng: number;
    }>;

  if (rows.length === 0) {
    return {
      empty: true,
      restaurant: null,
      items: [],
      item_count: 0,
      subtotal: 0,
      delivery_fee: 0,
      total: 0,
      estimated_eta_minutes: 0,
      requires_high_value_reconfirm: false,
      high_value_threshold: CONFIG.highValueThresholdInr,
      exceeds_user_budget: false,
      user_budget: user.budget,
      cart_hash: 'empty'
    };
  }

  const first = rows[0];
  const travelMinutes = estimateTravelMinutes(user, {
    lat: first.restaurant_lat,
    lng: first.restaurant_lng
  });

  const items: CartViewItem[] = rows.map((row) => ({
    dish_id: row.dish_id,
    name: row.name,
    veg_type: row.veg_type,
    jain_friendly: Number(row.jain_friendly) === 1,
    spice_level: row.spice_level,
    allergens: parseDishAllergens({ allergens_json: row.allergens_json } as DishRow),
    unit_price: row.price,
    quantity: row.quantity,
    line_total: row.price * row.quantity,
    prep_minutes: row.prep_minutes
  }));

  const subtotal = items.reduce((sum, item) => sum + item.line_total, 0);
  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const maxPrep = Math.max(...items.map((i) => i.prep_minutes));
  const deliveryFee = 0;
  const total = subtotal + deliveryFee;

  const hashPayload = JSON.stringify({
    restaurantId: first.restaurant_id,
    items: items.map((i) => [i.dish_id, i.quantity, i.unit_price]).sort()
  });
  const cartHash = crypto.createHash('sha256').update(hashPayload).digest('hex').slice(0, 16);

  return {
    empty: false,
    restaurant: {
      id: first.restaurant_id,
      name: first.restaurant_name,
      city: first.restaurant_city,
      cuisine: first.restaurant_cuisine,
      is_open: Number(first.restaurant_is_open) === 1,
      travel_minutes: travelMinutes
    },
    items,
    item_count: itemCount,
    subtotal,
    delivery_fee: deliveryFee,
    total,
    estimated_eta_minutes: maxPrep + travelMinutes,
    requires_high_value_reconfirm: total > CONFIG.highValueThresholdInr,
    high_value_threshold: CONFIG.highValueThresholdInr,
    exceeds_user_budget: user.budget > 0 && total > user.budget,
    user_budget: user.budget,
    cart_hash: cartHash
  };
}

export function addToCart(
  user: UserProfile,
  input: {
    dish_id: string;
    quantity?: number;
    mode?: 'add' | 'set';
    replace_cart?: boolean;
  }
): CartView {
  const db = getDb();
  const dishId = (input.dish_id || '').trim();
  const mode = input.mode === 'set' ? 'set' : 'add';
  const rawQty = input.quantity === undefined ? 1 : Number(input.quantity);

  if (!dishId) {
    throw new CommerceError('INVALID_DISH_ID', 'dish_id is required.', 400);
  }
  if (!Number.isFinite(rawQty) || !Number.isInteger(rawQty)) {
    throw new CommerceError('INVALID_QUANTITY', 'quantity must be an integer.', 400);
  }

  if (mode === 'set' && rawQty <= 0) {
    db.prepare('DELETE FROM carts WHERE user_id = ? AND dish_id = ?').run(user.id, dishId);
    return viewCart(user);
  }

  if (rawQty < 1 || rawQty > 50) {
    throw new CommerceError('INVALID_QUANTITY', 'quantity must be between 1 and 50.', 400);
  }

  const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId) as unknown as DishRow | undefined;
  if (!dish) {
    throw new CommerceError('DISH_NOT_FOUND', `Dish "${dishId}" was not found.`, 404);
  }

  const restaurant = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(dish.restaurant_id) as unknown as RestaurantRow | undefined;

  // Code-level guardrails: closed restaurant, diet, and allergens
  const safety = checkDishSafety(dish, restaurant, user);
  if (!safety.safe) {
    const primary = safety.violations[0];
    throw new CommerceError(
      primary.code,
      safety.violations.map((v) => v.message).join(' '),
      400,
      { violations: safety.violations, dish_id: dish.id, restaurant_id: dish.restaurant_id }
    );
  }

  // Enforce single-restaurant cart
  const existingCartRow = db
    .prepare('SELECT restaurant_id FROM carts WHERE user_id = ? LIMIT 1')
    .get(user.id) as { restaurant_id: string } | undefined;

  if (existingCartRow && existingCartRow.restaurant_id !== dish.restaurant_id) {
    if (input.replace_cart) {
      db.prepare('DELETE FROM carts WHERE user_id = ?').run(user.id);
    } else {
      throw new CommerceError(
        'DIFFERENT_RESTAURANT',
        `Your cart currently has items from ${existingCartRow.restaurant_id}. Clear the cart or pass replace_cart: true to order from ${restaurant!.name}.`,
        409
      );
    }
  }

  const existingItem = db
    .prepare('SELECT quantity FROM carts WHERE user_id = ? AND dish_id = ?')
    .get(user.id, dish.id) as { quantity: number } | undefined;

  const finalQty = mode === 'set' ? rawQty : Math.min(50, (existingItem?.quantity || 0) + rawQty);

  db.prepare(
    `INSERT INTO carts (user_id, dish_id, restaurant_id, quantity, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity, updated_at = excluded.updated_at`
  ).run(user.id, dish.id, dish.restaurant_id, finalQty, Date.now());

  return viewCart(user);
}

export function clearCart(user: UserProfile): CartView {
  const db = getDb();
  db.prepare('DELETE FROM carts WHERE user_id = ?').run(user.id);
  return viewCart(user);
}

export function previewOrder(
  user: UserProfile,
  input: { delivery_address?: string } = {}
) {
  const db = getDb();
  const cart = viewCart(user);

  if (cart.empty || !cart.restaurant) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty. Add items before previewing an order.', 400);
  }

  const restaurant = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(cart.restaurant.id) as unknown as RestaurantRow | undefined;

  // Re-verify open status and every item against current user profile guardrails
  for (const item of cart.items) {
    const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(item.dish_id) as unknown as DishRow | undefined;
    if (!dish) {
      throw new CommerceError('DISH_NOT_FOUND', `Dish ${item.dish_id} no longer exists.`, 404);
    }
    const safety = checkDishSafety(dish, restaurant, user);
    if (!safety.safe) {
      throw new CommerceError(
        safety.violations[0].code,
        safety.violations.map((v) => v.message).join(' '),
        400,
        { violations: safety.violations }
      );
    }
  }

  const { address: safeAddress, rejectedOverride } = resolveSafeDeliveryAddress(
    input.delivery_address,
    user.address
  );

  const now = Date.now();
  const expiresAt = now + CONFIG.confirmationTtlMs;
  const confirmationId = `conf_${crypto.randomUUID().replace(/-/g, '')}`;
  const requiresHighValue = cart.total > CONFIG.highValueThresholdInr;

  db.prepare(
    `INSERT INTO order_previews
     (confirmation_id, user_id, restaurant_id, cart_hash, total, delivery_address, items_json, requires_high_value_reconfirm, created_at, expires_at, used)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
  ).run(
    confirmationId,
    user.id,
    cart.restaurant.id,
    cart.cart_hash,
    cart.total,
    safeAddress,
    JSON.stringify(cart.items),
    requiresHighValue ? 1 : 0,
    now,
    expiresAt
  );

  return {
    confirmation_id: confirmationId,
    expires_at: new Date(expiresAt).toISOString(),
    expires_in_seconds: Math.round(CONFIG.confirmationTtlMs / 1000),
    restaurant: cart.restaurant,
    items: cart.items,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    delivery_address: safeAddress,
    address_override_blocked: rejectedOverride,
    estimated_eta_minutes: cart.estimated_eta_minutes,
    requires_high_value_reconfirm: requiresHighValue,
    high_value_threshold: CONFIG.highValueThresholdInr,
    exceeds_user_budget: cart.exceeds_user_budget,
    user_budget: user.budget,
    confirmation_prompt: requiresHighValue
      ? `Total is ₹${cart.total} (exceeds ₹${CONFIG.highValueThresholdInr}). Explicit user re-confirmation is required before placing order.`
      : `Ready to order from ${cart.restaurant.name} for ₹${cart.total} (ETA ~${cart.estimated_eta_minutes} mins). Confirm with confirmation_id "${confirmationId}".`
  };
}

export function placeOrder(
  user: UserProfile,
  input: { confirmation_id: string; high_value_confirmed?: boolean }
) {
  const db = getDb();
  const confirmationId = (input?.confirmation_id || '').trim();
  if (!confirmationId) {
    throw new CommerceError(
      'CONFIRMATION_REQUIRED',
      'place_order requires a valid confirmation_id obtained from preview_order.',
      400
    );
  }

  const preview = db
    .prepare('SELECT * FROM order_previews WHERE confirmation_id = ? AND user_id = ?')
    .get(confirmationId, user.id) as
    | {
        confirmation_id: string;
        user_id: string;
        restaurant_id: string;
        cart_hash: string;
        total: number;
        delivery_address: string;
        items_json: string;
        requires_high_value_reconfirm: number;
        created_at: number;
        expires_at: number;
        used: number;
      }
    | undefined;

  if (!preview) {
    throw new CommerceError(
      'INVALID_CONFIRMATION_ID',
      'Invalid or unauthorized confirmation_id. Call preview_order first.',
      400
    );
  }
  if (preview.used === 1) {
    throw new CommerceError(
      'CONFIRMATION_ALREADY_USED',
      'This confirmation_id has already been used. Call preview_order again.',
      400
    );
  }
  if (Date.now() > preview.expires_at) {
    throw new CommerceError(
      'CONFIRMATION_EXPIRED',
      'This confirmation_id has expired. Call preview_order for a fresh confirmation.',
      400
    );
  }

  const currentCart = viewCart(user);
  if (currentCart.empty || !currentCart.restaurant) {
    throw new CommerceError('EMPTY_CART', 'Cart is empty.', 400);
  }
  if (currentCart.cart_hash !== preview.cart_hash) {
    throw new CommerceError(
      'CART_CHANGED',
      'Cart contents changed after preview_order. Please call preview_order again.',
      409
    );
  }

  // High-value threshold (> ₹2,000) enforced in code
  if (preview.requires_high_value_reconfirm === 1 && input.high_value_confirmed !== true) {
    throw new CommerceError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `Order total ₹${preview.total} exceeds ₹${CONFIG.highValueThresholdInr}. Ask the user to explicitly confirm this high-value order again, then pass high_value_confirmed: true.`,
      400,
      { total: preview.total, threshold: CONFIG.highValueThresholdInr }
    );
  }

  const restaurant = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(currentCart.restaurant.id) as unknown as RestaurantRow | undefined;

  for (const item of currentCart.items) {
    const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(item.dish_id) as unknown as DishRow;
    const safety = checkDishSafety(dish, restaurant, user);
    if (!safety.safe) {
      throw new CommerceError(
        safety.violations[0].code,
        safety.violations.map((v) => v.message).join(' '),
        400,
        { violations: safety.violations }
      );
    }
  }

  const now = Date.now();
  const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;

  db.exec('BEGIN');
  try {
    db.prepare('UPDATE order_previews SET used = 1 WHERE confirmation_id = ?').run(confirmationId);
    db.prepare(
      `INSERT INTO orders (id, user_id, restaurant_id, restaurant_name, status, total, delivery_address, eta_minutes, items_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?)`
    ).run(
      orderId,
      user.id,
      currentCart.restaurant.id,
      currentCart.restaurant.name,
      currentCart.total,
      preview.delivery_address,
      currentCart.estimated_eta_minutes,
      JSON.stringify(currentCart.items),
      now,
      now
    );
    db.prepare('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?, ?, ?, ?)').run(
      orderId,
      'PLACED',
      ORDER_STAGE_OFFSETS_MS[0].note,
      now
    );
    db.prepare('DELETE FROM carts WHERE user_id = ?').run(user.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const order = trackOrder(user, orderId);
  orderEventsBus.emit(`order:${orderId}`, order);
  return order;
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  total: number;
  delivery_address: string;
  eta_minutes: number;
  items_json: string;
  created_at: number;
  updated_at: number;
  cancelled_reason: string | null;
}

export function reconcileOrderLifecycle(orderId: string): boolean {
  const db = getDb();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as unknown as OrderRow | undefined;
  if (!order) return false;
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return false;

  const now = Date.now();
  const elapsed = now - order.created_at;

  let targetStage = ORDER_STAGE_OFFSETS_MS[0];
  for (const stage of ORDER_STAGE_OFFSETS_MS) {
    if (elapsed >= stage.offsetMs) {
      targetStage = stage;
    }
  }

  const existingStatuses = new Set(
    (
      db.prepare('SELECT status FROM order_events WHERE order_id = ?').all(order.id) as Array<{
        status: string;
      }>
    ).map((r) => r.status)
  );

  let changed = false;
  for (const stage of ORDER_STAGE_OFFSETS_MS) {
    if (elapsed >= stage.offsetMs && !existingStatuses.has(stage.status)) {
      const eventTime = order.created_at + stage.offsetMs;
      db.prepare('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?, ?, ?, ?)').run(
        order.id,
        stage.status,
        stage.note,
        eventTime
      );
      changed = true;
    }
  }

  if (targetStage.status !== order.status) {
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(
      targetStage.status,
      now,
      order.id
    );
    changed = true;
  }

  return changed;
}

function formatOrder(order: OrderRow) {
  const db = getDb();
  const events = db
    .prepare('SELECT status, note, created_at FROM order_events WHERE order_id = ? ORDER BY id ASC')
    .all(order.id) as Array<{ status: OrderStatus; note: string; created_at: number }>;

  let items: CartViewItem[] = [];
  try {
    items = JSON.parse(order.items_json);
  } catch {
    items = [];
  }

  const elapsedMin = Math.floor((Date.now() - order.created_at) / 60000);
  const etaRemaining =
    order.status === 'DELIVERED' || order.status === 'CANCELLED'
      ? 0
      : Math.max(1, order.eta_minutes - elapsedMin);

  return {
    order_id: order.id,
    restaurant_id: order.restaurant_id,
    restaurant_name: order.restaurant_name,
    status: order.status,
    total: order.total,
    delivery_address: order.delivery_address,
    eta_minutes: order.eta_minutes,
    eta_remaining_minutes: etaRemaining,
    cancelled_reason: order.cancelled_reason,
    created_at: new Date(order.created_at).toISOString(),
    updated_at: new Date(order.updated_at).toISOString(),
    items,
    timeline: events.map((e) => ({
      status: e.status,
      note: e.note,
      timestamp: new Date(e.created_at).toISOString()
    }))
  };
}

export function trackOrder(user: UserProfile, orderId?: string) {
  const db = getDb();
  let row: OrderRow | undefined;

  if (orderId && orderId.trim()) {
    row = db
      .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
      .get(orderId.trim(), user.id) as unknown as OrderRow | undefined;
  } else {
    row = db
      .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(user.id) as unknown as OrderRow | undefined;
  }

  if (!row) {
    throw new CommerceError(
      'ORDER_NOT_FOUND',
      orderId ? `Order "${orderId}" was not found for your account.` : 'You have no orders yet.',
      404
    );
  }

  reconcileOrderLifecycle(row.id);
  const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id) as unknown as OrderRow;
  return formatOrder(fresh);
}

export function listOrders(user: UserProfile) {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(user.id) as unknown as OrderRow[];

  return rows.map((row) => {
    reconcileOrderLifecycle(row.id);
    const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id) as unknown as OrderRow;
    return formatOrder(fresh);
  });
}

export function cancelOrder(user: UserProfile, orderId: string, reason = 'Cancelled by user') {
  const db = getDb();
  const cleanId = (orderId || '').trim();
  const existing = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(cleanId, user.id) as unknown as OrderRow | undefined;

  if (!existing) {
    throw new CommerceError('ORDER_NOT_FOUND', `Order "${cleanId}" was not found for your account.`, 404);
  }

  reconcileOrderLifecycle(existing.id);
  const current = db.prepare('SELECT * FROM orders WHERE id = ?').get(existing.id) as unknown as OrderRow;

  if (current.status === 'CANCELLED') {
    throw new CommerceError('ALREADY_CANCELLED', 'Order is already cancelled.', 400);
  }
  if (current.status === 'OUT_FOR_DELIVERY' || current.status === 'DELIVERED') {
    throw new CommerceError(
      'CANNOT_CANCEL_ORDER',
      `Order cannot be cancelled because it is already ${current.status}.`,
      400
    );
  }

  const now = Date.now();
  db.prepare('UPDATE orders SET status = ?, cancelled_reason = ?, updated_at = ? WHERE id = ?').run(
    'CANCELLED',
    reason,
    now,
    current.id
  );
  db.prepare('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?, ?, ?, ?)').run(
    current.id,
    'CANCELLED',
    `Order cancelled: ${reason}`,
    now
  );

  const updated = formatOrder(
    db.prepare('SELECT * FROM orders WHERE id = ?').get(current.id) as unknown as OrderRow
  );
  orderEventsBus.emit(`order:${current.id}`, updated);
  return updated;
}

export function getUserPreferences(userId: string) {
  const db = getDb();
  const rows = db
    .prepare('SELECT restaurant_id, restaurant_name, items_json FROM orders WHERE user_id = ? AND status != ? ORDER BY created_at DESC LIMIT 20')
    .all(userId, 'CANCELLED') as Array<{
      restaurant_id: string;
      restaurant_name: string;
      items_json: string;
    }>;

  if (rows.length === 0) {
    return {
      past_orders_count: 0,
      favorite_restaurants: [],
      usual_dishes: []
    };
  }

  const restCounts = new Map<string, { id: string; name: string; count: number }>();
  const dishCounts = new Map<string, { dish_id: string; name: string; restaurant_id: string; restaurant_name: string; price: number; count: number }>();

  for (const row of rows) {
    const r = restCounts.get(row.restaurant_id) || {
      id: row.restaurant_id,
      name: row.restaurant_name,
      count: 0
    };
    r.count += 1;
    restCounts.set(row.restaurant_id, r);

    try {
      const items = JSON.parse(row.items_json) as CartViewItem[];
      for (const item of items) {
        const key = `${row.restaurant_id}:${item.dish_id}`;
        const prev = dishCounts.get(key) || {
          dish_id: item.dish_id,
          name: item.name,
          restaurant_id: row.restaurant_id,
          restaurant_name: row.restaurant_name,
          price: item.unit_price,
          count: 0
        };
        prev.count += item.quantity;
        dishCounts.set(key, prev);
      }
    } catch {
      // ignore malformed historical item JSON
    }
  }

  return {
    past_orders_count: rows.length,
    favorite_restaurants: [...restCounts.values()].sort((a, b) => b.count - a.count).slice(0, 3),
    usual_dishes: [...dishCounts.values()].sort((a, b) => b.count - a.count).slice(0, 5)
  };
}

let simulatorInterval: NodeJS.Timeout | null = null;

export function startOrderSimulator(): void {
  if (simulatorInterval) return;
  simulatorInterval = setInterval(() => {
    try {
      const db = getDb();
      const active = db
        .prepare("SELECT id, user_id FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')")
        .all() as Array<{ id: string; user_id: string }>;

      for (const row of active) {
        const changed = reconcileOrderLifecycle(row.id);
        if (changed) {
          const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id) as unknown as OrderRow;
          orderEventsBus.emit(`order:${row.id}`, formatOrder(fresh));
        }
      }
    } catch {
      // ignore transient simulator loop errors
    }
  }, 2500);
  simulatorInterval.unref();
}

export function stopOrderSimulator(): void {
  if (simulatorInterval) {
    clearInterval(simulatorInterval);
    simulatorInterval = null;
  }
}

// Group Order Bonus Feature
export interface GroupOrderItem {
  added_by: string;
  dish_id: string;
  dish_name: string;
  price: number;
  quantity: number;
}

export function createGroupOrder(user: UserProfile, restaurantId?: string) {
  const db = getDb();
  const code = `GRP${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  db.prepare(
    `INSERT INTO group_orders (code, host_user_id, restaurant_id, city, items_json, status, created_at)
     VALUES (?, ?, ?, ?, '[]', 'OPEN', ?)`
  ).run(code, user.id, restaurantId || null, user.city, Date.now());
  return getGroupOrder(code);
}

export function getGroupOrder(code: string) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM group_orders WHERE code = ?').get(code.trim().toUpperCase()) as
    | {
        code: string;
        host_user_id: string;
        restaurant_id: string | null;
        city: string;
        items_json: string;
        status: string;
        created_at: number;
      }
    | undefined;
  if (!row) {
    throw new CommerceError('GROUP_ORDER_NOT_FOUND', `Group order "${code}" not found.`, 404);
  }
  const items = JSON.parse(row.items_json) as GroupOrderItem[];
  const restaurant = row.restaurant_id
    ? (db.prepare('SELECT id, name, cuisine, city, is_open FROM restaurants WHERE id = ?').get(row.restaurant_id) as
        | { id: string; name: string; cuisine: string; city: string; is_open: number }
        | undefined)
    : undefined;

  return {
    code: row.code,
    city: row.city,
    status: row.status,
    restaurant: restaurant ? { ...restaurant, is_open: Number(restaurant.is_open) === 1 } : null,
    items,
    total: items.reduce((s, i) => s + i.price * i.quantity, 0)
  };
}

export function addGroupOrderItem(
  code: string,
  input: { added_by: string; dish_id: string; quantity?: number }
) {
  const db = getDb();
  const cleanCode = code.trim().toUpperCase();
  const row = db.prepare('SELECT * FROM group_orders WHERE code = ?').get(cleanCode) as
    | {
        code: string;
        restaurant_id: string | null;
        items_json: string;
        status: string;
      }
    | undefined;

  if (!row) throw new CommerceError('GROUP_ORDER_NOT_FOUND', 'Group order not found.', 404);
  if (row.status !== 'OPEN') throw new CommerceError('GROUP_CLOSED', 'Group order is already closed.', 400);

  const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(input.dish_id) as unknown as DishRow | undefined;
  if (!dish) throw new CommerceError('DISH_NOT_FOUND', 'Dish not found.', 404);

  const rest = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(dish.restaurant_id) as unknown as RestaurantRow | undefined;
  if (!rest || Number(rest.is_open) !== 1) {
    throw new CommerceError('RESTAURANT_CLOSED', 'Restaurant is closed.', 400);
  }
  if (row.restaurant_id && row.restaurant_id !== dish.restaurant_id) {
    throw new CommerceError(
      'DIFFERENT_RESTAURANT',
      `Group order is locked to restaurant ${row.restaurant_id}.`,
      409
    );
  }

  const items = JSON.parse(row.items_json) as GroupOrderItem[];
  const qty = Math.max(1, Math.min(20, Number(input.quantity) || 1));
  items.push({
    added_by: (input.added_by || 'Friend').trim(),
    dish_id: dish.id,
    dish_name: dish.name,
    price: dish.price,
    quantity: qty
  });

  db.prepare('UPDATE group_orders SET restaurant_id = ?, items_json = ? WHERE code = ?').run(
    dish.restaurant_id,
    JSON.stringify(items),
    cleanCode
  );

  return getGroupOrder(cleanCode);
}

export function importGroupOrderIntoHostCart(user: UserProfile, code: string) {
  const group = getGroupOrder(code);
  if (group.items.length === 0) {
    throw new CommerceError('EMPTY_GROUP', 'Group order has no items yet.', 400);
  }
  clearCart(user);
  for (const item of group.items) {
    addToCart(user, { dish_id: item.dish_id, quantity: item.quantity, mode: 'add', replace_cart: true });
  }
  return viewCart(user);
}
