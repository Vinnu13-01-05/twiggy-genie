import { getDb } from './db.js';

const db = getDb();
const restaurants = (db.prepare('SELECT COUNT(*) AS cnt FROM restaurants').get() as { cnt: number }).cnt;
const dishes = (db.prepare('SELECT COUNT(*) AS cnt FROM dishes').get() as { cnt: number }).cnt;
const users = (db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number }).cnt;

console.log(`Twiggy Genie DB ready: ${restaurants} restaurants, ${dishes} dishes, ${users} users.`);
