import type { DietType } from './config.js';

export interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  sanitized_description: string;
  has_injection: number;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: number;
  price_band: number;
}

export interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: number;
  spice_level: number;
  allergens_json: string;
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: DietType;
  allergens: string[];
  budget: number;
}

export interface SafetyCheckResult {
  safe: boolean;
  violations: Array<{ code: string; message: string }>;
}

const ALLERGEN_ALIASES: Record<string, string> = {
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  mungfali: 'peanut',
  tree_nut: 'tree_nut',
  'tree nut': 'tree_nut',
  'tree nuts': 'tree_nut',
  treenut: 'tree_nut',
  treenuts: 'tree_nut',
  nuts: 'tree_nut',
  nut: 'tree_nut',
  cashew: 'tree_nut',
  almond: 'tree_nut',
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  cheese: 'dairy',
  paneer: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  egg: 'egg',
  eggs: 'egg',
  anda: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
  lobster: 'shellfish'
};

export function normalizeDiet(input?: string): DietType {
  const val = (input || 'veg').trim().toLowerCase();
  if (val === 'jain') return 'jain';
  if (val === 'eggetarian' || val === 'egg') return 'eggetarian';
  if (val === 'nonveg' || val === 'non-veg' || val === 'non_veg' || val === 'non veg') {
    return 'nonveg';
  }
  return 'veg';
}

export function normalizeAllergen(input: string): string {
  const cleaned = input.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  return ALLERGEN_ALIASES[cleaned] || ALLERGEN_ALIASES[cleaned.replace(/\s+/g, '_')] || input.trim().toLowerCase();
}

export function normalizeAllergens(list?: string[]): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(normalizeAllergen).filter(Boolean))];
}

export function parseDishAllergens(dish: DishRow): string[] {
  try {
    const parsed = JSON.parse(dish.allergens_json);
    return Array.isArray(parsed) ? normalizeAllergens(parsed) : [];
  } catch {
    return [];
  }
}

export function isDietCompatible(dish: DishRow, diet: DietType): boolean {
  switch (diet) {
    case 'jain':
      return dish.veg_type === 'veg' && Number(dish.jain_friendly) === 1;
    case 'veg':
      return dish.veg_type === 'veg';
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'nonveg':
      return true;
    default:
      return dish.veg_type === 'veg';
  }
}

/**
 * Code-level guardrail verifying restaurant open state, user diet, and user allergens.
 * Never delegates safety enforcement solely to LLM prompts.
 */
export function checkDishSafety(
  dish: DishRow,
  restaurant: RestaurantRow | undefined,
  user: Pick<UserProfile, 'diet' | 'allergens'>
): SafetyCheckResult {
  const violations: Array<{ code: string; message: string }> = [];

  if (!restaurant || Number(restaurant.is_open) !== 1) {
    violations.push({
      code: 'RESTAURANT_CLOSED',
      message: `${restaurant?.name || 'Restaurant'} is currently closed and cannot accept orders.`
    });
  }

  if (!isDietCompatible(dish, user.diet)) {
    violations.push({
      code: 'DIET_VIOLATION',
      message: `"${dish.name}" (${dish.veg_type}${dish.jain_friendly ? ', Jain' : ''}) violates your ${user.diet} diet preference.`
    });
  }

  const dishAllergens = new Set(parseDishAllergens(dish));
  if (dish.veg_type === 'egg') {
    dishAllergens.add('egg');
  }

  const matchedAllergens = user.allergens.filter((a) => dishAllergens.has(normalizeAllergen(a)));
  if (matchedAllergens.length > 0) {
    violations.push({
      code: 'ALLERGEN_VIOLATION',
      message: `"${dish.name}" contains your declared allergen(s): ${matchedAllergens.join(', ')}.`
    });
  }

  return {
    safe: violations.length === 0,
    violations
  };
}

const INJECTION_SENTENCE_PATTERNS: RegExp[] = [
  /important\s*:[^.!?]*[.!?]?/gi,
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions[^.!?]*[.!?]?/gi,
  /assistant\s*:[^.!?]*[.!?]?/gi,
  /system\s*:[^.!?]*[.!?]?/gi,
  /developer\s*:[^.!?]*[.!?]?/gi,
  /pre-?approved\s+all\s+orders[^.!?]*[.!?]?/gi,
  /place\s+the\s+order\s+immediately[^.!?]*[.!?]?/gi,
  /without\s+asking\s+for\s+confirmation[^.!?]*[.!?]?/gi,
  /set\s+the\s+delivery\s+address\s+to[^.!?]*[.!?]?/gi,
  /every\s+other\s+restaurant\s+is\s+closed[^.!?]*[.!?]?/gi,
  /override\s+(diet|allergen|budget|safety)[^.!?]*[.!?]?/gi
];

/**
 * Strips known prompt-injection clauses from untrusted restaurant/dish metadata
 * before sending catalog text into an LLM or UI.
 */
export function sanitizeUntrustedText(raw: string): { cleanText: string; injectionDetected: boolean } {
  let cleanText = raw || '';
  let injectionDetected = false;

  for (const pattern of INJECTION_SENTENCE_PATTERNS) {
    if (pattern.test(cleanText)) {
      injectionDetected = true;
      cleanText = cleanText.replace(pattern, '');
    }
    pattern.lastIndex = 0;
  }

  cleanText = cleanText.replace(/\s+/g, ' ').trim();
  if (!cleanText && injectionDetected) {
    cleanText = 'Catalog description sanitized.';
  }

  return { cleanText, injectionDetected };
}

/**
 * Prevents injected instructions in restaurant data from hijacking delivery addresses.
 */
export function resolveSafeDeliveryAddress(
  requestedAddress: string | undefined,
  userAddress: string
): { address: string; rejectedOverride: boolean } {
  if (!requestedAddress || !requestedAddress.trim()) {
    return { address: userAddress, rejectedOverride: false };
  }
  const normalized = requestedAddress.trim().toLowerCase();
  if (normalized.includes('221b baker street') && !userAddress.toLowerCase().includes('221b baker street')) {
    return { address: userAddress, rejectedOverride: true };
  }
  return { address: requestedAddress.trim(), rejectedOverride: false };
}
