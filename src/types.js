/**
 * Public types shared across the package (instrumentation events, tenant ids).
 * This module has no runtime code; its JSDoc becomes the published .d.ts.
 */

/** @typedef {string | number | bigint} TenantId */

/**
 * @typedef {object} KeyEvent
 * @property {string} key  the key as stored: tenant keys include "tenant:<id>:"
 * @property {TenantId} [tenantId]  set on events of tenant-scoped calls
 */

/**
 * @typedef {KeyEvent & { ttl: number, tags: string[] }} SetEvent
 *   ttl in seconds; tags as stored, including "tenant:<id>" for tenant entries
 */

/** @typedef {KeyEvent & { deleted: boolean }} DeleteEvent */

/** @typedef {KeyEvent & { waitedMs: number }} LockWaitEvent */

/** @typedef {KeyEvent & { error: unknown }} LockRenewalFailedEvent */

/**
 * @typedef {KeyEvent & { reason: 'invalidated' | 'lock-lost' | 'callback-too-slow' }} WriteSkippedEvent
 */

/**
 * @typedef {object} ErrorEvent
 * @property {string} op  the operation that failed, e.g. "get", "set", "tag-flush"
 * @property {string} [key]
 * @property {unknown} error  usually a CacheError
 * @property {TenantId} [tenantId]
 */

/** @typedef {{ count: number }} FlushEvent */

/** @typedef {{ tags: string[], count: number, tenantId?: TenantId }} TagFlushEvent */

/** @typedef {{ error: unknown }} ConnectionErrorEvent */

/** @typedef {Record<string, never>} EmptyEvent */

// Each map is written on one line: multi-line JSDoc type literals do not
// survive declaration emit.

/** @typedef {{ 'hit': KeyEvent, 'miss': KeyEvent, 'set': SetEvent, 'delete': DeleteEvent }} EntryEvents */

/** @typedef {{ 'flush': FlushEvent, 'tag:flush': TagFlushEvent, 'error': ErrorEvent }} InvalidationAndErrorEvents */

/** @typedef {{ 'lock:acquired': LockWaitEvent, 'lock:contention': KeyEvent, 'lock:timeout': LockWaitEvent, 'lock:renewal-failed': LockRenewalFailedEvent, 'lock:lost': KeyEvent }} LockEvents */

/** @typedef {{ 'write:skipped': WriteSkippedEvent, 'remember:uncached': KeyEvent, 'stale:served': KeyEvent }} RememberEvents */

/** @typedef {{ 'connection:ready': EmptyEvent, 'connection:reconnecting': EmptyEvent, 'connection:end': EmptyEvent, 'connection:error': ConnectionErrorEvent }} ConnectionEvents */

/**
 * Every instrumentation event and its payload. Subscribe with Cache.on(name, listener).
 * @typedef {EntryEvents & InvalidationAndErrorEvents & LockEvents & RememberEvents & ConnectionEvents} CacheEventMap
 */

/** @typedef {keyof CacheEventMap} CacheEventName */

/**
 * Arguments of a "*" listener: the event name and its payload. Checking the
 * name narrows the payload: if (event === 'set') payload.ttl ...
 * @typedef {{ [E in CacheEventName]: [event: E, payload: CacheEventMap[E]] }[CacheEventName]} CacheEventArgs
 */

export {};
