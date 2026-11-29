export interface TryOnSlot {
  slot: string;
  category: string;
  imagePath: string;
  colors?: string;
  material?: string;
  notes?: string;
  description?: string;
}

export interface TryOnInput {
  referenceImagePath: string;
  slots: TryOnSlot[];
  outfitName: string;
  aesthetic?: string;
  bodyProfile: {
    heightCm?: number | null;
    weightKg?: number | null;
    build?: string;
    fitPrefs?: string;
  };
  prompt?: string;
  seed?: number;
}

export interface TryOnResult {
  provider: string;
  model: string;
  contentType: string;
  bytesBase64: string;
  costUsd?: number;
  meta: Record<string, unknown>;
}

export interface TryOnProvider {
  name: string;
  model: string;
  generate(input: TryOnInput): Promise<TryOnResult>;
}

export interface ClosetItemLike {
  id: number;
  category: string;
  colors?: string;
  material?: string;
  notes?: string;
  description?: string;
}

export interface MissingItem {
  slot: string;
  suggestion: string;
}

export interface StylistSuggestion {
  id?: number;
  recipeId?: number | null;
  recipe: { name: string; aesthetic: string; slots: Record<string, number> };
  ownedItemIds: number[];
  missingItems: MissingItem[];
  reasoning: string;
}

export interface StylistRequest {
  aesthetic: string;
  items: ClosetItemLike[];
  bodyProfile: { heightCm?: number | null; weightKg?: number | null; build?: string; fitPrefs?: string };
}

export interface StylistProvider {
  name: string;
  model: string;
  suggest(request: StylistRequest): Promise<StylistSuggestion[]>;
}

export interface VideoTryOnInput {
  lookImagePath: string;
  motionPrompt: string;
  outfitSummary: string;
  bodyProfile: { heightCm?: number | null; weightKg?: number | null; build?: string; fitPrefs?: string };
  seed?: number;
}

export interface VideoTryOnResult {
  provider: string;
  model: string;
  contentType: string;
  bytesBase64: string;
  costUsd?: number;
  driftScore?: number;
  meta: Record<string, unknown>;
}

export interface VideoGenerationProvider {
  name: string;
  model: string;
  generate(input: VideoTryOnInput): Promise<VideoTryOnResult>;
}