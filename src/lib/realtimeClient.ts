// Realtime WebRTC voice session, ported from gods-eye-view's realtimeConnection.js.
// Browser mic + generated speech travel over negotiated media tracks; a
// "oai-events" data channel carries events, transcripts, and function calls.

import { REALTIME_PAID_TOOL_NAMES } from './agentActions';

export interface RealtimeCallbacks {
  onStatus: (status: string, detail?: string) => void;
  onTranscript: (delta: string) => void;
  onToolCall: (name: string, args: Record<string, unknown>, callId: string) => Promise<string>;
  onPlaybackBlocked?: (blocked: boolean) => void;
  onDiagnostic?: (event: VoiceDiagnosticEvent, value?: string) => void;
  /** Live UI snapshot sent with the SDP offer so the voice agent starts with
   *  the real screen instead of an empty one. Optional. */
  getAppState?: () => Record<string, unknown> | null | undefined;
}

export type VoiceDiagnosticEvent =
  | 'mic_request'
  | 'mic_acquired'
  | 'ice_gathered'
  | 'broker_started'
  | 'broker_completed'
  | 'remote_description_set'
  | 'startup_failed'
  | 'ownership_blocked'
  | 'usage_input_tokens'
  | 'usage_output_tokens'
  | 'usage_total_tokens'
  | 'rate_limit_limit'
  | 'rate_limit_remaining'
  | 'rate_limit_reset_seconds'
  | 'connection_open'
  | 'connection_closed'
  | 'input_speech_started'
  | 'input_speech_stopped'
  | 'response_created'
  | 'response_done'
  | 'remote_audio_received'
  | 'playback_started'
  | 'playback_blocked';

// Reconnect policy: a bounded number of attempts with exponential backoff. The
// session never loops forever — after the last attempt the user gets a clear
// terminal error and has to press talk again.
const MAX_RECONNECTS = 3;
const RECONNECT_BASE_MS = 600;
const RECONNECT_MAX_MS = 6000;
// A connection that lasts this long resets the attempt counter.
const STABLE_CONNECTION_MS = 30_000;

// Per-session ceiling on paid tool calls (renders / videos / backgrounds /
// re-tagging), so a model loop cannot spend without bound. Configurable.
const DEFAULT_MAX_PAID_TOOLS = 6;

function paidToolCap(): number {
  const raw = Number(process.env.NEXT_PUBLIC_AGENT_MAX_PAID_ACTIONS_PER_SESSION);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_PAID_TOOLS;
}

// Realtime conversation item IDs are capped at 32 characters. Keep all
// client-generated protocol IDs within that stricter limit even though
// event_id itself permits a longer value. A 24-25 hex suffix still provides
// at least 96 bits of randomness while leaving room for a readable prefix.
function realtimeId(prefix: 'vc_ctx_' | 'vc_del_' | 'vc_drop_'): string {
  const suffixLength = 32 - prefix.length;
  return `${prefix}${crypto.randomUUID().replaceAll('-', '').slice(0, suffixLength)}`;
}

function partKey(part: Record<string, unknown>): string {
  try {
    return JSON.stringify(part);
  } catch {
    return '';
  }
}

// The realtime item schema wants input_image.image_url to BE the data URL
// string. Callers build parts with the chat-completions shape
// ({ image_url: { url } }), which the API rejects with
// "expected a base64-encoded data URL, but got an object instead".
function normalizeParts(parts: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return parts.map((part) => {
    if (part.type !== 'input_image') return part;
    const raw = part.image_url as unknown;
    if (raw && typeof raw === 'object') {
      const url = (raw as { url?: unknown }).url;
      if (typeof url === 'string') return { ...part, image_url: url };
    }
    return part;
  });
}

function uniqueParts(parts: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    const key = partKey(part);
    if (key && seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out;
}

export class RealtimeSession {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private stream: MediaStream | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private callbacks: RealtimeCallbacks;
  private started = false;
  private epoch = 0;
  // The Realtime API allows only ONE active response per conversation. Track it
  // so we never send 'response.create' while another response is still running
  // (which returns "Conversation already has an active response in progress").
  private responseActive = false;
  private pendingResponse: 'speech' | 'tool' | null = null;
  private pendingSpeechItemIds = new Set<string>();
  private stoppedSpeechItemIds = new Set<string>();
  private committedSpeechItemIds = new Set<string>();
  private createdSpeechItemIds = new Set<string>();
  private responseGeneration = 0;
  private blockedResponseGenerations = new Set<number>();
  private responseBlockedUntil = 0;
  private starting = false;
  private releaseOwnership: (() => void) | null = null;
  private contextItemId: string | null = null;
  private pendingContext: Array<Record<string, unknown>> | null = null;
  // The parts of the FIRST context message that identify the person. They are
  // re-attached to every later context update so a stage switch never drops the
  // person's photo from the conversation.
  private identityParts: Array<Record<string, unknown>> | null = null;
  private lastContext: Array<Record<string, unknown>> | null = null;
  // Tool executions currently running. While non-zero no speech response may be
  // created (it would answer without the tool result and often repeat the tool).
  private toolInFlight = 0;
  private inflightTools = new Map<string, string>();
  private paidToolsUsed = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectedAt = 0;
  private userStopped = false;
  // Set when a reconnect established a brand-new provider session, so the last
  // screen context (person + stage) is injected once into that session.
  private reinjectContext = false;

  constructor(callbacks: RealtimeCallbacks) {
    this.callbacks = callbacks;
  }

  get isActive(): boolean {
    return !!this.pc && this.pc.connectionState !== 'closed';
  }

  async start(opts: { reconnect?: boolean } = {}): Promise<void> {
    if (this.isActive || this.starting) return;
    this.starting = true;
    this.userStopped = false;
    this.clearReconnectTimer();
    const reconnecting = opts.reconnect === true;
    if (!reconnecting) {
      this.reconnectAttempts = 0;
      this.connectedAt = 0;
      this.reinjectContext = false;
      this.paidToolsUsed = 0;
    }
    this.stop({ preserveStatus: true, keepMedia: true, keepContext: reconnecting, internal: true });
    this.starting = true;
    this.epoch += 1;
    const epoch = this.epoch;
    const startedAt = performance.now();

    if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
      this.callbacks.onStatus('error', 'WebRTC microphone support unavailable');
      this.starting = false;
      return;
    }

    const current = () => epoch === this.epoch;
    const owns = () => current() && this.pc?.connectionState !== 'closed';
    try {
      if (!(await this.acquireOwnership())) {
        if (current()) {
          this.callbacks.onDiagnostic?.('ownership_blocked');
          this.callbacks.onStatus('error', 'Voice is already active in another Virtual Closet tab. Stop it there, then try again.');
        }
        return;
      }
      if (!current()) {
        this.releaseOwnership?.();
        this.releaseOwnership = null;
        return;
      }
      const liveMic = this.stream && this.stream.getAudioTracks().some((t) => t.readyState === 'live') ? this.stream : null;
      if (!liveMic) {
        this.callbacks.onStatus('connecting', 'Requesting microphone…');
        this.callbacks.onDiagnostic?.('mic_request', '0');
        this.stream = await this.getMic();
      } else {
        this.callbacks.onStatus('connecting', 'Reconnecting voice…');
      }
      this.callbacks.onDiagnostic?.('mic_acquired', this.elapsed(startedAt));
      if (!owns()) return;
      this.callbacks.onStatus('connecting', 'Microphone ready - connecting voice.');
      const micStream = this.stream;
      if (!micStream) {
        this.fatal('Microphone stream unavailable');
        return;
      }
      this.pc = new RTCPeerConnection();
      this.pc.ontrack = (event) => {
        if (!this.audioEl) {
          this.audioEl = document.createElement('audio');
          this.audioEl.autoplay = true;
          document.body.appendChild(this.audioEl);
        }
        this.audioEl.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        this.callbacks.onDiagnostic?.('remote_audio_received');
        void this.resumeAudio();
      };
      this.pc.onconnectionstatechange = () => {
        if (!owns()) return;
        if (this.pc?.connectionState === 'failed') this.fatal('WebRTC connection failed');
      };
      this.pc.oniceconnectionstatechange = () => {
        if (!owns()) return;
        if (this.pc?.iceConnectionState === 'failed') this.fatal('ICE connection failed');
      };
      for (const track of micStream.getTracks()) this.pc.addTrack(track, micStream);

      this.dc = this.pc.createDataChannel('oai-events');
      const dc = this.dc;
      dc.addEventListener('open', () => {
        if (owns() && dc === this.dc) {
          this.callbacks.onDiagnostic?.('connection_open');
          this.callbacks.onStatus('listening', 'Connected - talk now');
        }
      });
      dc.addEventListener('message', (e) => {
        if (owns() && dc === this.dc && dc.readyState === 'open') void this.handleEvent(e);
      });
      dc.addEventListener('close', () => {
        if (owns() && this.started) {
          this.callbacks.onDiagnostic?.('connection_closed');
          this.fatal('connection closed');
        }
      });
      dc.addEventListener('error', () => {
        if (owns()) this.fatal('data channel error');
      });

      const offer = await this.pc.createOffer();
      if (!owns()) return;
      await this.pc.setLocalDescription(offer);
      if (this.pc.iceGatheringState !== 'complete') {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('ICE gathering timed out')), 10000);
          const onState = () => {
            if (this.pc?.iceGatheringState === 'complete') {
              clearTimeout(timeout);
              this.pc?.removeEventListener('icegatheringstatechange', onState);
              resolve();
            }
          };
          this.pc?.addEventListener('icegatheringstatechange', onState);
        });
      }
      this.callbacks.onDiagnostic?.('ice_gathered', this.elapsed(startedAt));
      if (!owns()) return;
      const sdp = this.pc.localDescription?.sdp;
      if (!sdp) throw new Error('missing local SDP offer');

      this.callbacks.onDiagnostic?.('broker_started', this.elapsed(startedAt));
      // Send SDP + the live UI snapshot so the broker can build instructions
      // that match the actual screen. The OpenAI key stays server-side.
      const appState = this.callbacks.getAppState?.();
      const res = await fetch('/api/voice/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Omitting appState lets the broker use the snapshot the page staged
        // moments earlier with its own state-only POST.
        body: JSON.stringify(appState && typeof appState === 'object' ? { sdp, appState } : { sdp }),
      });
      this.callbacks.onDiagnostic?.('broker_completed', this.elapsed(startedAt));
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`session failed: ${t.slice(0, 200)}`);
      }
      if (!owns()) return;
      const answerSdp = await res.text();
      await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
      this.callbacks.onDiagnostic?.('remote_description_set', this.elapsed(startedAt));
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.callbacks.onDiagnostic?.('startup_failed', this.elapsed(startedAt));
      this.failStart(error instanceof Error ? error.message : String(error), reconnecting);
    } finally {
      if (current()) this.starting = false;
    }
  }

  private elapsed(startedAt: number): string {
    return String(Math.max(0, Math.round(performance.now() - startedAt))).slice(0, 40);
  }

  private async acquireOwnership(): Promise<boolean> {
    if (!navigator.locks?.request) return true;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      void navigator.locks.request('virtual-closet-voice', { ifAvailable: true }, async (lock) => {
        if (!lock) {
          settled = true;
          resolve(false);
          return;
        }
        let release!: () => void;
        const held = new Promise<void>((done) => { release = done; });
        this.releaseOwnership = release;
        settled = true;
        resolve(true);
        await held;
        if (this.releaseOwnership === release) this.releaseOwnership = null;
      }).catch(() => {
        if (!settled) resolve(false);
      });
    });
  }

  // This resumes the current live remote stream. It cannot replay speech that
  // already passed while browser playback was blocked.
  async resumeAudio(): Promise<boolean> {
    if (!this.audioEl?.srcObject) return false;
    try {
      await this.audioEl.play();
      this.callbacks.onPlaybackBlocked?.(false);
      this.callbacks.onDiagnostic?.('playback_started');
      return true;
    } catch (error) {
      this.callbacks.onPlaybackBlocked?.(true);
      const errorName = error instanceof DOMException ? error.name : 'PlayError';
      this.callbacks.onDiagnostic?.('playback_blocked', errorName.slice(0, 40));
      return false;
    }
  }

  // Request the microphone with a timeout and a clear, actionable message when
  // the browser blocks or never answers (a hung prompt used to leave the agent
  // stuck on "Requesting microphone" forever).
  private async getMic(): Promise<MediaStream> {
    const media = navigator.mediaDevices;
    if (!media?.getUserMedia) throw new Error('microphone access is unavailable in this browser');
    const preferred = media.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const attempt = preferred.catch((err) => {
      const name = (err as { name?: string } | undefined)?.name;
      if (name === 'OverconstrainedError' || name === 'TypeError') return media.getUserMedia({ audio: true });
      throw err;
    });
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        attempt.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
        reject(new Error('microphone permission was not granted — allow mic access, then press talk again'));
      }, 20000);
    });
    try {
      return await Promise.race([attempt, timeout]);
    } catch (err) {
      const name = (err as { name?: string } | undefined)?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new Error('microphone is blocked — allow mic access for this site, then press talk again');
      }
      throw err;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  stop(opts: { preserveStatus?: boolean; keepMedia?: boolean; keepContext?: boolean; internal?: boolean } = {}): void {
    if (!opts.internal) this.userStopped = true;
    this.epoch += 1;
    this.clearReconnectTimer();
    try {
      this.dc?.close();
    } catch {
      /* no-op */
    }
    try {
      this.pc?.close();
    } catch {
      /* no-op */
    }
    if (!opts.keepMedia) {
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
      if (this.audioEl) this.audioEl.remove();
      this.audioEl = null;
    }
    this.dc = null;
    this.pc = null;
    this.started = false;
    this.responseActive = false;
    this.pendingResponse = null;
    this.pendingSpeechItemIds.clear();
    this.stoppedSpeechItemIds.clear();
    this.committedSpeechItemIds.clear();
    this.createdSpeechItemIds.clear();
    this.responseGeneration = 0;
    this.blockedResponseGenerations.clear();
    this.responseBlockedUntil = 0;
    this.contextItemId = null;
    this.pendingContext = null;
    this.toolInFlight = 0;
    this.inflightTools.clear();
    this.starting = false;
    if (!opts.keepContext) {
      this.identityParts = null;
      this.lastContext = null;
    }
    this.releaseOwnership?.();
    this.releaseOwnership = null;
    this.callbacks.onPlaybackBlocked?.(false);
    if (!opts.preserveStatus) this.callbacks.onStatus('idle', 'Session ended');
  }

  send(event: Record<string, unknown>): void {
    if (!this.dc || this.dc.readyState !== 'open') return;
    try {
      this.dc.send(JSON.stringify(event));
    } catch {
      /* no-op */
    }
  }

  replaceContextMessage(content: Array<Record<string, unknown>>): void {
    if (!this.dc || this.dc.readyState !== 'open') return;
    const merged = this.withIdentity(normalizeParts(content));
    if (this.responseActive) {
      // Queue instead of overwriting: two updates during one response used to
      // collapse into the last one and silently lose the other.
      this.pendingContext = uniqueParts([...(this.pendingContext ?? []), ...merged]);
      return;
    }
    this.applyContextMessage(merged);
  }

  // The first context message starts with the person photo. Remember it and
  // re-attach it whenever a later update (a stage switch, a "look at this") does
  // not include the person, so "how does this suit my face" always has a face
  // to look at. Only the person is kept — the stage image is meant to be
  // replaced by the update.
  private withIdentity(content: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    const first = content[0];
    const leading = first && typeof first === 'object' && (first as { type?: unknown }).type === 'input_image' ? first : undefined;
    if (!this.identityParts) {
      if (leading) this.identityParts = [leading];
      return content;
    }
    const present = new Set(content.map(partKey));
    const missingIdentity = this.identityParts.filter((part) => !present.has(partKey(part)));
    return missingIdentity.length ? [...missingIdentity, ...content] : content;
  }

  private applyContextMessage(content: Array<Record<string, unknown>>): void {
    const nextId = realtimeId('vc_ctx_');
    if (this.contextItemId) {
      this.send({
        event_id: realtimeId('vc_del_'),
        type: 'conversation.item.delete',
        item_id: this.contextItemId,
      });
    }
    this.send({
      type: 'conversation.item.create',
      item: { id: nextId, type: 'message', role: 'user', content },
    });
    this.contextItemId = nextId;
    this.lastContext = content;
  }

  private flushPendingContext(): void {
    const content = this.pendingContext;
    this.pendingContext = null;
    if (content?.length) this.applyContextMessage(content);
  }

  // Ask the server for a model turn. Safe to call any time: if a response is
  // already in progress — or a tool is still executing — we mark it pending and
  // fire it once that work ends.
  requestResponse(reason: 'speech' | 'tool' = 'tool', speechItemId?: string): void {
    if (!this.dc || this.dc.readyState !== 'open') return;
    if (reason === 'speech' && speechItemId) this.pendingSpeechItemIds.add(speechItemId);
    if (performance.now() < this.responseBlockedUntil) {
      if (reason === 'speech') this.dropPendingSpeech('That turn was not sent because voice is cooling down. Wait a moment, then say it again.');
      else this.callbacks.onStatus('listening', 'Rate limit cooling down - wait a moment, then try again.');
      return;
    }
    // A render takes seconds; answering speech before the tool result exists is
    // what produced duplicate renders. Defer until the tool output is sent.
    if (this.toolInFlight > 0) {
      if (reason === 'speech' || !this.pendingResponse) this.pendingResponse = reason;
      return;
    }
    if (this.responseActive) {
      if (reason === 'speech' || !this.pendingResponse) this.pendingResponse = reason;
      return;
    }
    if (reason === 'speech') this.pendingSpeechItemIds.clear();
    // Whatever was queued (a spoken turn, a tool result) is included in this
    // response, so it is no longer pending.
    this.pendingResponse = null;
    this.responseActive = true;
    this.send({ type: 'response.create' });
  }

  private dropPendingSpeech(message: string): void {
    for (const itemId of this.pendingSpeechItemIds) {
      this.send({
        event_id: realtimeId('vc_drop_'),
        type: 'conversation.item.delete',
        item_id: itemId,
      });
    }
    this.pendingSpeechItemIds.clear();
    if (this.pendingResponse === 'speech') this.pendingResponse = null;
    this.callbacks.onStatus('listening', message);
  }

  private maybeRequestCommittedSpeech(itemId: string): void {
    if (
      !this.stoppedSpeechItemIds.has(itemId)
      || !this.committedSpeechItemIds.has(itemId)
      || !this.createdSpeechItemIds.has(itemId)
    ) return;
    this.stoppedSpeechItemIds.delete(itemId);
    this.committedSpeechItemIds.delete(itemId);
    this.createdSpeechItemIds.delete(itemId);
    this.requestResponse('speech', itemId);
  }

  private noteCreatedAudioItem(ev: Record<string, unknown>): void {
    const item = ev.item as { id?: unknown; role?: unknown; content?: unknown } | undefined;
    if (typeof item?.id !== 'string' || item.role !== 'user' || !Array.isArray(item.content)) return;
    const hasAudio = item.content.some((part) => (
      typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'input_audio'
    ));
    if (!hasAudio) return;
    this.createdSpeechItemIds.add(item.id);
    this.maybeRequestCommittedSpeech(item.id);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // Terminal failure: either retry with bounded backoff, or stop for real with
  // a message the user can act on. Never loops forever.
  private fatal(msg: string): void {
    if (!this.userStopped && this.reconnectAttempts < MAX_RECONNECTS) {
      this.scheduleReconnect(msg);
      return;
    }
    this.userStopped = true;
    this.callbacks.onStatus('error', msg);
    this.stop({ preserveStatus: true });
  }

  // A failure while establishing the session (mic denied, broker rejected, …)
  // is terminal on the first try — except during a reconnect, where it counts
  // against the same bounded budget.
  private failStart(msg: string, reconnecting: boolean): void {
    if (reconnecting && this.reconnectAttempts < MAX_RECONNECTS) {
      this.scheduleReconnect(msg);
      return;
    }
    this.userStopped = true;
    this.callbacks.onStatus('error', msg);
    this.stop({ preserveStatus: true });
  }

  private scheduleReconnect(reason: string): void {
    this.reconnectAttempts += 1;
    const attempt = this.reconnectAttempts;
    if (attempt > MAX_RECONNECTS) {
      this.fatal(reason);
      return;
    }
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (attempt - 1));
    this.callbacks.onStatus('connecting', `Voice disconnected (${reason}). Reconnecting ${attempt}/${MAX_RECONNECTS}…`);
    // Tear down the dead peer/data channel and keep the mic + last context.
    this.stop({ preserveStatus: true, keepMedia: true, keepContext: true, internal: true });
    this.reinjectContext = true;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.userStopped) {
        this.callbacks.onStatus('error', 'Voice connection lost. Press talk to reconnect.');
        return;
      }
      void this.start({ reconnect: true });
    }, delay);
  }

  private async handleEvent(e: MessageEvent): Promise<void> {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(String(e.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (ev.type) {
      // GA lifecycle events (the old 'session.started' no longer fires).
      case 'session.created':
      case 'session.updated':
      case 'session.started': {
        const wasStable = this.connectedAt > 0 && performance.now() - this.connectedAt > STABLE_CONNECTION_MS;
        if (wasStable) this.reconnectAttempts = 0;
        this.connectedAt = performance.now();
        this.started = true;
        this.callbacks.onStatus('listening', 'Connected — talk now');
        // A reconnect is a brand-new provider session: re-inject the screen
        // context (person + stage) once so the agent is not blind after a drop.
        const context = this.lastContext;
        if (this.reinjectContext && context?.length) {
          this.reinjectContext = false;
          this.applyContextMessage(context);
        }
        break;
      }
      case 'session.closed':
        // Provider-side session end (e.g. max duration) is recoverable.
        this.fatal('session closed by the provider');
        break;
      case 'input_audio_buffer.speech_started':
        this.callbacks.onDiagnostic?.('input_speech_started');
        break;
      case 'input_audio_buffer.speech_stopped':
        this.callbacks.onDiagnostic?.('input_speech_stopped');
        if (typeof ev.item_id === 'string') {
          this.stoppedSpeechItemIds.add(ev.item_id);
          this.maybeRequestCommittedSpeech(ev.item_id);
        }
        break;
      case 'input_audio_buffer.committed':
        if (typeof ev.item_id === 'string') {
          this.committedSpeechItemIds.add(ev.item_id);
          this.maybeRequestCommittedSpeech(ev.item_id);
        }
        break;
      case 'conversation.item.created':
      case 'conversation.item.added':
      case 'conversation.item.done':
        this.noteCreatedAudioItem(ev);
        break;
      // The agent's spoken words. GA renamed this from 'response.audio_transcript.delta'
      // to 'response.output_audio_transcript.delta'; handle both so the transcript
      // shows regardless of API version.
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
      case 'response.output_text.delta':
        if (typeof ev.delta === 'string') this.callbacks.onTranscript(ev.delta);
        break;
      case 'response.created':
        this.responseActive = true;
        this.responseGeneration += 1;
        if (this.blockedResponseGenerations.size > 128) {
          const oldest = Math.min(...this.blockedResponseGenerations);
          this.blockedResponseGenerations.delete(oldest);
        }
        this.callbacks.onDiagnostic?.('response_created');
        break;
      case 'response.function_call_arguments.done':
        await this.runTool(ev);
        break;
      case 'response.done': {
        this.responseActive = false;
        const response = ev.response as {
          status?: string;
          status_details?: { reason?: string; error?: { message?: string } };
          usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
        } | undefined;
        const status = response?.status;
        const generation = this.responseGeneration;
        const pendingResponse = this.pendingResponse;
        this.pendingResponse = null;
        this.callbacks.onDiagnostic?.('response_done', status?.slice(0, 40) || 'unknown');
        const usage = response?.usage;
        if (Number.isFinite(usage?.input_tokens)) this.callbacks.onDiagnostic?.('usage_input_tokens', String(usage!.input_tokens));
        if (Number.isFinite(usage?.output_tokens)) this.callbacks.onDiagnostic?.('usage_output_tokens', String(usage!.output_tokens));
        if (Number.isFinite(usage?.total_tokens)) this.callbacks.onDiagnostic?.('usage_total_tokens', String(usage!.total_tokens));
        this.flushPendingContext();
        if (status === 'cancelled') {
          this.blockedResponseGenerations.add(generation);
          if (pendingResponse === 'speech') this.requestResponse('speech');
        } else if (status && status !== 'completed') {
          this.blockedResponseGenerations.add(generation);
          if (pendingResponse === 'speech') {
            this.dropPendingSpeech('That turn was not sent because the previous voice reply failed. Please say it again.');
          }
          const detail = response?.status_details;
          const reason = detail?.error?.message || detail?.reason || `the agent turn ended with status: ${status}`;
          this.callbacks.onStatus(
            'error',
            reason === 'max_output_tokens' ? 'The voice reply reached its safe length limit. Ask it to continue if needed.' : reason
          );
        } else if (pendingResponse) {
          this.requestResponse(pendingResponse);
        }
        break;
      }
      case 'rate_limits.updated': {
        const limits = Array.isArray(ev.rate_limits) ? ev.rate_limits as Array<Record<string, unknown>> : [];
        const tokenLimit = limits.find((limit) => limit.name === 'tokens');
        if (tokenLimit) {
          if (Number.isFinite(tokenLimit.limit)) this.callbacks.onDiagnostic?.('rate_limit_limit', String(tokenLimit.limit));
          if (Number.isFinite(tokenLimit.remaining)) this.callbacks.onDiagnostic?.('rate_limit_remaining', String(tokenLimit.remaining));
          if (Number.isFinite(tokenLimit.reset_seconds)) this.callbacks.onDiagnostic?.('rate_limit_reset_seconds', String(tokenLimit.reset_seconds));
          if (Number(tokenLimit.remaining) <= 0 && Number(tokenLimit.reset_seconds) > 0) {
            this.responseBlockedUntil = performance.now() + Number(tokenLimit.reset_seconds) * 1000;
          }
        }
        break;
      }
      case 'error':
        if (typeof ev.event_id === 'string' && (ev.event_id.startsWith('vc_del_') || ev.event_id.startsWith('vc_drop_'))) break;
        this.responseActive = false;
        if (this.pendingResponse === 'speech' || this.pendingSpeechItemIds.size > 0) {
          this.dropPendingSpeech('That turn was not sent because voice hit an error. Please wait a moment, then say it again.');
        }
        this.pendingResponse = null;
        this.blockedResponseGenerations.add(this.responseGeneration);
        {
          const message = (ev.error as { message?: string } | undefined)?.message || 'realtime error';
          const retrySeconds = Number(message.match(/try again in ([0-9.]+)s/i)?.[1] ?? 0);
          if (retrySeconds > 0) this.responseBlockedUntil = performance.now() + retrySeconds * 1000;
          this.callbacks.onStatus('error', message);
        }
        break;
      default:
        break;
    }
  }

  private async runTool(ev: Record<string, unknown>): Promise<void> {
    const parentGeneration = this.responseGeneration;
    const name = typeof ev.name === 'string' ? ev.name : '';
    const callId = typeof ev.call_id === 'string' ? ev.call_id : '';
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(typeof ev.arguments === 'string' ? ev.arguments : '{}') as Record<string, unknown>;
    } catch {
      args = {};
    }
    const signature = `${name}:${partKey(args)}`;
    let output = '';
    if (this.inflightTools.has(signature)) {
      // The same call arrived again while the first is still running (usually a
      // speech response that raced the tool). Never render twice for one intent.
      output = JSON.stringify({
        status: 'rejected',
        errorCode: 'duplicate_in_flight',
        summary: 'That exact action is already running; it was not repeated. Wait for its result.',
        retryable: true,
      });
    } else if (REALTIME_PAID_TOOL_NAMES.has(name) && this.paidToolsUsed >= paidToolCap()) {
      output = JSON.stringify({
        status: 'rejected',
        errorCode: 'spend_cap',
        summary: `This voice session is limited to ${paidToolCap()} paid actions (renders, videos, backgrounds, re-tagging), and the limit is reached. Tell the user plainly and ask them to continue in a new session.`,
        retryable: false,
      });
    } else {
      this.inflightTools.set(signature, callId);
      if (REALTIME_PAID_TOOL_NAMES.has(name)) this.paidToolsUsed += 1;
      this.toolInFlight += 1;
      try {
        output = await this.callbacks.onToolCall(name, args, callId);
      } catch (err) {
        output = `error: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        this.inflightTools.delete(signature);
        this.toolInFlight = Math.max(0, this.toolInFlight - 1);
      }
    }
    if (this.dc && this.dc.readyState === 'open') {
      this.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: callId, output },
      });
      // NOT a raw response.create: use the guarded request so several tool calls
      // in one response don't fire overlapping responses.
      if (!this.blockedResponseGenerations.has(parentGeneration)) this.requestResponse('tool');
    }
  }
}
