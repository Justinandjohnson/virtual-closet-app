// A single, process-wide serial queue for heavy generations (try-on images and
// videos). Only ONE generation runs at a time; the rest wait their turn. This
// stops parallel generations from competing for the provider and slowing each
// other down.
//
// Stored on globalThis so every Next.js route bundle (each is its own module
// instance) shares the SAME queue.
interface QueueState {
  tasks: Array<() => Promise<void>>;
  running: boolean;
}

const g = globalThis as unknown as { __virtualClosetQueue?: QueueState };

function state(): QueueState {
  if (!g.__virtualClosetQueue) g.__virtualClosetQueue = { tasks: [], running: false };
  return g.__virtualClosetQueue;
}

export function enqueue(task: () => Promise<void>): void {
  const s = state();
  s.tasks.push(task);
  void drain();
}

async function drain(): Promise<void> {
  const s = state();
  if (s.running) return;
  s.running = true;
  try {
    while (s.tasks.length) {
      const task = s.tasks.shift()!;
      try {
        await task();
      } catch {
        // Each job runner records its own failure on the job row.
      }
    }
  } finally {
    s.running = false;
  }
}

/** Number of jobs waiting or running (for status reporting). */
export function queueDepth(): number {
  const s = state();
  return s.tasks.length + (s.running ? 1 : 0);
}
