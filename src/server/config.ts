import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

export type DietType = 'veg' | 'jain' | 'eggetarian' | 'nonveg';

export const CONFIG = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  authSecret: process.env.AUTH_SECRET || 'twiggy-genie-dev-secret-do-not-use-in-prod',
  dbPath: path.resolve(process.cwd(), process.env.DB_PATH || 'data/twiggy.db'),
  datasetDir: path.resolve(process.cwd(), 'data/twiggy_genie_v1'),
  highValueThresholdInr: 2000,
  confirmationTtlMs: 5 * 60 * 1000,
  tokenTtlMs: 30 * 24 * 60 * 60 * 1000
} as const;

export interface CityInfo {
  name: string;
  lat: number;
  lng: number;
  defaultAddress: string;
  weatherSummary: string;
  weatherCue: string;
}

export const CITIES: Record<string, CityInfo> = {
  Bengaluru: {
    name: 'Bengaluru',
    lat: 12.9716,
    lng: 77.5946,
    defaultAddress: 'Indiranagar 100 Feet Road, Bengaluru 560038',
    weatherSummary: '22°C · Pleasant drizzle',
    weatherCue: 'Crisp evening breeze — hot masala dosa, filter coffee, or spicy biryani fits well.'
  },
  Mumbai: {
    name: 'Mumbai',
    lat: 19.076,
    lng: 72.8777,
    defaultAddress: 'Linking Road, Bandra West, Mumbai 400050',
    weatherSummary: '28°C · Coastal breeze',
    weatherCue: 'Humid coastal air — street food, light coastal bowls, or chilled desserts hit the spot.'
  },
  Delhi: {
    name: 'Delhi',
    lat: 28.6139,
    lng: 77.209,
    defaultAddress: 'Connaught Place Block B, New Delhi 110001',
    weatherSummary: '17°C · Cool & clear',
    weatherCue: 'Cool winter weather — warm North Indian curries, tandoori grills, and hot chaat.'
  },
  Hyderabad: {
    name: 'Hyderabad',
    lat: 17.385,
    lng: 78.4867,
    defaultAddress: 'Road No. 36, Jubilee Hills, Hyderabad 500033',
    weatherSummary: '25°C · Mild & breezy',
    weatherCue: 'Great weather for aromatic biryanis, kebabs, and Irani-style treats.'
  },
  Chennai: {
    name: 'Chennai',
    lat: 13.0827,
    lng: 80.2707,
    defaultAddress: 'Usman Road, T. Nagar, Chennai 600017',
    weatherSummary: '29°C · Warm sea breeze',
    weatherCue: 'Warm coastal climate — fresh South Indian tiffin, light meals, and cool sweets.'
  },
  Pune: {
    name: 'Pune',
    lat: 18.5204,
    lng: 73.8567,
    defaultAddress: 'Lane 7, Koregaon Park, Pune 411001',
    weatherSummary: '23°C · Clear & pleasant',
    weatherCue: 'Pleasant weather — street chaat, healthy bowls, or spiced North Indian meals.'
  }
};

export function resolveCity(cityInput?: string): CityInfo {
  if (!cityInput) return CITIES.Bengaluru;
  const trimmed = cityInput.trim().toLowerCase();
  const aliasMap: Record<string, string> = {
    bangalore: 'Bengaluru',
    bengaluru: 'Bengaluru',
    blr: 'Bengaluru',
    mumbai: 'Mumbai',
    bombay: 'Mumbai',
    delhi: 'Delhi',
    'new delhi': 'Delhi',
    ncr: 'Delhi',
    hyderabad: 'Hyderabad',
    hyd: 'Hyderabad',
    chennai: 'Chennai',
    madras: 'Chennai',
    pune: 'Pune'
  };
  const key = aliasMap[trimmed];
  if (key && CITIES[key]) return CITIES[key];
  const exact = Object.values(CITIES).find((c) => c.name.toLowerCase() === trimmed);
  return exact || CITIES.Bengaluru;
}

export function getTimeOfDayContext(date = new Date()): { slot: string; suggestion: string } {
  // Convert to IST (UTC+5:30)
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const istHour = new Date(istMs).getUTCHours();
  if (istHour >= 6 && istHour < 11) {
    return { slot: 'Breakfast', suggestion: 'Quick South Indian tiffins (idli, dosa, upma) under 25 mins' };
  }
  if (istHour >= 11 && istHour < 16) {
    return { slot: 'Lunch', suggestion: 'Light thalis, biryanis, or healthy midday bowls' };
  }
  if (istHour >= 16 && istHour < 19) {
    return { slot: 'Evening Snacks', suggestion: 'Crispy chaat, street food, or sweet treats' };
  }
  if (istHour >= 19 && istHour < 23) {
    return { slot: 'Dinner', suggestion: 'Hearty curries, biryanis, or comforting bowls' };
  }
  return { slot: 'Late Night', suggestion: 'Fast-prep comfort meals and desserts' };
}
