// Realtime session tool definitions now derive from the single shared action
// spec in agentActions.ts, so the voice agent and the text agent expose exactly
// the same capabilities.
import { realtimeTools } from './agentActions';

export const REALTIME_TOOLS = realtimeTools();
