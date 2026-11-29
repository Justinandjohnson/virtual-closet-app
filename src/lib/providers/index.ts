import { createOpenRouterProvider } from './openrouter';
import { createOpenRouterStylistProvider } from './stylist-openrouter';
import { createOpenRouterVideoProvider } from './video-openrouter';
import type { StylistProvider, TryOnProvider, VideoGenerationProvider } from './types';

export type { TryOnProvider, TryOnInput, TryOnResult, TryOnSlot } from './types';
export type { StylistProvider, StylistRequest, StylistSuggestion, MissingItem } from './types';
export type { VideoGenerationProvider, VideoTryOnInput, VideoTryOnResult } from './types';

export function getProvider(name?: string): TryOnProvider {
  const requested = (name || process.env.TRYON_PROVIDER || 'openrouter').toLowerCase();
  if (requested === 'openrouter') return createOpenRouterProvider();
  throw new Error(`unknown provider: ${requested}`);
}

export function getStylistProvider(name?: string): StylistProvider {
  const requested = (name || process.env.STYLIST_PROVIDER || 'openrouter').toLowerCase();
  if (requested === 'openrouter') return createOpenRouterStylistProvider();
  throw new Error(`unknown stylist provider: ${requested}`);
}

export function getVideoProvider(name?: string): VideoGenerationProvider {
  const requested = (name || process.env.VIDEO_PROVIDER || 'openrouter').toLowerCase();
  if (requested === 'openrouter') return createOpenRouterVideoProvider();
  throw new Error(`unknown video provider: ${requested}`);
}
