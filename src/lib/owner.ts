import { AsyncLocalStorage } from 'node:async_hooks';
import { LOCAL_OWNER } from './db';

/**
 * Request-scoped owner. Every read and write of an owned table is filtered by
 * `currentOwner()`; nothing may assume 'local' except the desktop build, which
 * resolves to it explicitly through the route wrapper.
 *
 * AsyncLocalStorage is used rather than a module variable because one Node
 * process serves many requests concurrently: a shared variable would hand one
 * visitor's request the previous visitor's owner under load.
 */
type OwnerContext = { ownerId: string };

const store = new AsyncLocalStorage<OwnerContext>();

export function currentOwner(): string {
  return store.getStore()?.ownerId ?? LOCAL_OWNER;
}

export function hasOwnerContext(): boolean {
  return store.getStore() !== undefined;
}

export function runAs<T>(ownerId: string, fn: () => T): T {
  return store.run({ ownerId }, fn);
}

/**
 * Deferred work (the generation queue, resume-after-restart, background GC) is
 * invoked long after the request that scheduled it returned, so the ALS context
 * is gone. Those call sites capture the owner here and re-enter it explicitly.
 */
export function withOwner<T>(ownerId: string, fn: () => Promise<T>): Promise<T> {
  return store.run({ ownerId }, fn);
}
