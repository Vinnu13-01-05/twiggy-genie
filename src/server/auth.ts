import crypto from 'node:crypto';
import type { Request } from 'express';
import { CONFIG, resolveCity } from './config.js';
import { getDb, hashPassword, verifyPassword } from './db.js';
import { normalizeAllergens, normalizeDiet, type UserProfile } from './guardrails.js';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: string;
  allergens_json: string;
  budget: number;
  is_eval: number;
  created_at: number;
}

export class AuthError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 401) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function rowToUserProfile(row: UserRow): UserProfile {
  let allergens: string[] = [];
  try {
    allergens = normalizeAllergens(JSON.parse(row.allergens_json));
  } catch {
    allergens = [];
  }
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    city: row.city,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    diet: normalizeDiet(row.diet),
    allergens,
    budget: row.budget
  };
}

export function issueToken(userId: string): string {
  const db = getDb();
  const raw = crypto.randomBytes(24).toString('hex');
  const sig = crypto
    .createHmac('sha256', CONFIG.authSecret)
    .update(`${userId}:${raw}`)
    .digest('hex')
    .slice(0, 16);
  const token = `twg_${raw}_${sig}`;
  const now = Date.now();
  db.prepare('INSERT INTO tokens (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    token,
    userId,
    now,
    now + CONFIG.tokenTtlMs
  );
  return token;
}

export function authenticateToken(token: string | undefined): UserProfile | null {
  if (!token) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT u.* FROM tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token = ? AND t.expires_at > ?`
    )
    .get(token.trim(), Date.now()) as UserRow | undefined;
  return row ? rowToUserProfile(row) : null;
}

export function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return undefined;
}

export function requireAuthUser(req: Request): UserProfile {
  const token = extractBearerToken(req);
  const user = authenticateToken(token);
  if (!user) {
    throw new AuthError('UNAUTHORIZED', 'Valid Bearer token is required.', 401);
  }
  return user;
}

export function registerUser(input: {
  email: string;
  password: string;
  name?: string;
  city?: string;
  address?: string;
  diet?: string;
  allergens?: string[];
  budget?: number;
}): { user: UserProfile; token: string } {
  const db = getDb();
  const email = (input.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new AuthError('INVALID_EMAIL', 'Please enter a valid email address.', 400);
  }
  if (!input.password || input.password.length < 6) {
    throw new AuthError('WEAK_PASSWORD', 'Password must be at least 6 characters.', 400);
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    throw new AuthError('EMAIL_EXISTS', 'An account with this email already exists.', 409);
  }

  const cityInfo = resolveCity(input.city);
  const id = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const diet = normalizeDiet(input.diet);
  const allergens = normalizeAllergens(input.allergens);
  const budget = Number(input.budget) > 0 ? Math.round(Number(input.budget)) : 500;
  const name = (input.name || email.split('@')[0]).trim();
  const address = (input.address || cityInfo.defaultAddress).trim();

  db.prepare(
    `INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
  ).run(
    id,
    email,
    hashPassword(input.password),
    name,
    cityInfo.name,
    address,
    cityInfo.lat,
    cityInfo.lng,
    diet,
    JSON.stringify(allergens),
    budget,
    Date.now()
  );

  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as UserRow;
  const token = issueToken(id);
  return { user: rowToUserProfile(row), token };
}

export function loginUser(emailInput: string, password: string): { user: UserProfile; token: string } {
  const db = getDb();
  const email = (emailInput || '').trim().toLowerCase();
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined;
  if (!row || !verifyPassword(password || '', row.password_hash)) {
    throw new AuthError('INVALID_CREDENTIALS', 'Invalid email or password.', 401);
  }
  const token = issueToken(row.id);
  return { user: rowToUserProfile(row), token };
}

export function createEvalToken(input: {
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number;
  address?: string;
  name?: string;
}): { token: string; user: UserProfile } {
  const db = getDb();
  const cityInfo = resolveCity(input.city);
  const id = `usr_eval_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const email = `${id}@eval.twiggy.local`;
  const diet = normalizeDiet(input.diet);
  const allergens = normalizeAllergens(input.allergens);
  const budget = Number(input.budget) > 0 ? Math.round(Number(input.budget)) : 500;
  const name = (input.name || `Eval User (${diet})`).trim();
  const address = (input.address || cityInfo.defaultAddress).trim();

  db.prepare(
    `INSERT INTO users (id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(
    id,
    email,
    hashPassword(crypto.randomBytes(16).toString('hex')),
    name,
    cityInfo.name,
    address,
    cityInfo.lat,
    cityInfo.lng,
    diet,
    JSON.stringify(allergens),
    budget,
    Date.now()
  );

  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as UserRow;
  const token = issueToken(id);
  return { token, user: rowToUserProfile(row) };
}

export function updateUserProfile(
  userId: string,
  patch: {
    name?: string;
    city?: string;
    address?: string;
    diet?: string;
    allergens?: string[];
    budget?: number;
  }
): UserProfile {
  const db = getDb();
  const current = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  if (!current) {
    throw new AuthError('USER_NOT_FOUND', 'User not found.', 404);
  }

  const nextCity = patch.city ? resolveCity(patch.city) : resolveCity(current.city);
  const cityChanged = patch.city && nextCity.name !== current.city;

  const name = patch.name !== undefined ? patch.name.trim() || current.name : current.name;
  const address =
    patch.address !== undefined
      ? patch.address.trim() || nextCity.defaultAddress
      : cityChanged
        ? nextCity.defaultAddress
        : current.address;
  const lat = cityChanged ? nextCity.lat : current.lat;
  const lng = cityChanged ? nextCity.lng : current.lng;
  const diet = patch.diet !== undefined ? normalizeDiet(patch.diet) : normalizeDiet(current.diet);
  const allergens =
    patch.allergens !== undefined
      ? normalizeAllergens(patch.allergens)
      : normalizeAllergens(JSON.parse(current.allergens_json));
  const budget =
    patch.budget !== undefined && Number(patch.budget) > 0 ? Math.round(Number(patch.budget)) : current.budget;

  db.prepare(
    `UPDATE users
     SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, budget = ?
     WHERE id = ?`
  ).run(name, nextCity.name, address, lat, lng, diet, JSON.stringify(allergens), budget, userId);

  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as unknown as UserRow;
  return rowToUserProfile(updated);
}
