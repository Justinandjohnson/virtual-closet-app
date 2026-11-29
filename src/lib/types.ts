export const CATEGORIES = [
  'shirt',
  'pants',
  'shoes',
  'watch',
  'hat',
  'outerwear',
  'accessory',
  'other',
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface UserProfileRow {
  id: number;
  display_name: string;
  height_cm: number | null;
  weight_kg: number | null;
  build: string;
  fit_prefs: string;
  consent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReferenceImageRow {
  id: number;
  profile_id: number;
  path: string;
  active: number;
  created_at: string;
}

export interface ClosetItemRow {
  id: number;
  image_path: string;
  category: string;
  colors: string;
  material: string;
  notes: string;
  source_name: string;
  description: string;
  confidence: number | null;
  tag_status: string;
  tag_error: string | null;
  archived: number;
  created_at: string;
}

export interface OutfitRecipeRow {
  id: number;
  name: string;
  aesthetic: string;
  slots: string; // JSON: { slot: itemId }
  notes: string;
  background: string; // '' = keep original | 'white' | scene image URL
  created_at: string;
}

export interface TryOnJobRow {
  id: number;
  recipe_id: number;
  provider: string;
  model: string;
  prompt: string;
  params: string; // JSON
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  error: string | null;
  output_artifact_id: number | null;
  cost_usd: number | null;
  created_at: string;
  updated_at: string;
}

export interface GeneratedLookRow {
  id: number;
  job_id: number;
  image_path: string;
  recipe_snapshot: string; // JSON
  input_hashes: string; // JSON
  provider_meta: string; // JSON
  rating: number | null;
  favorite: number;
  alt_text: string;
  created_at: string;
}

export interface VideoJobRow {
  id: number;
  look_id: number;
  motion_prompt: string;
  provider: string;
  model: string;
  params: string; // JSON
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  error: string | null;
  drift_score: number | null;
  output_path: string | null;
  cost_usd: number | null;
  created_at: string;
  updated_at: string;
}

export interface StylistRecommendationRow {
  id: number;
  aesthetic: string;
  recipe_id: number | null;
  owned_item_ids: string; // JSON array
  missing_items: string; // JSON array
  reasoning: string;
  created_at: string;
}

export interface BackgroundAssetRow {
  id: number;
  image_path: string;
  source: string; // upload | pinterest | generated
  label: string;
  archived: number;
  created_at: string;
}

export function parseJson<T>(s: string, fallback: T): T {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
