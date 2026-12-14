// Type-level tests for the published declarations. Nothing here runs: the file
// only has to compile (see tsconfig.json). Lines marked @ts-expect-error must
// fail to compile, so the types also reject misuse.
import Cache, {
  CacheConnectionError,
  CacheError,
  CacheValidationError,
  createCache,
  LockTimeoutError,
  SerializationError,
  TaggedCache,
  TenantCache,
  type CacheConfig,
  type CacheEventMap,
  type TenantId,
} from 'cache-remember';
import { createClient } from 'redis';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function expectType<T extends true>(_: T): void {}

interface Course {
  id: number;
  title: string;
}
declare function findCourse(id: number): Promise<Course | null>;

async function globalApi() {
  // remember() returns what the callback returns
  const course = await Cache.remember('course:101', 300, () => findCourse(101));
  expectType<Equal<typeof course, Course | null>>(true);

  const sync = await Cache.remember('plans', null, () => ['free', 'pro']);
  expectType<Equal<typeof sync, string[]>>(true);

  // get(): undefined on a miss, or the default
  const a = await Cache.get<Course>('course:101');
  expectType<Equal<typeof a, Course | undefined>>(true);
  const b = await Cache.get<Course | null>('course:101', null);
  expectType<Equal<typeof b, Course | null>>(true);
  const c = await Cache.get('k');
  expectType<Equal<typeof c, unknown>>(true);

  const stored: boolean = await Cache.set('k', { a: 1 }, 60);
  const exists: boolean = await Cache.has('k');
  const deleted: boolean = await Cache.forget('k');
  const flushed: number = await Cache.flush();
  void [stored, exists, deleted, flushed];

  await Cache.remember('report', 3600, async () => 1, { requireLock: true });
  const key: string = Cache.key('course', 101, 'chapters');
  void key;

  // @ts-expect-error TTL must be a number
  await Cache.set('k', 1, '60');
  // @ts-expect-error callback is required
  await Cache.remember('k', 60);
}

async function tags() {
  const tagged: TaggedCache = Cache.tags(['courses', 'course:101']);
  const course = await tagged.remember('course:101', 300, () => findCourse(101));
  expectType<Equal<typeof course, Course | null>>(true);
  const n: number = await Cache.tags('courses').flush();
  void n;
}

async function tenants(req: { user: { tenantId: number } }) {
  const cache: TenantCache = Cache.forTenant(req.user.tenantId);
  const id: TenantId = cache.tenantId;
  void id;

  const course = await cache.remember('course:101', 300, () => findCourse(101));
  expectType<Equal<typeof course, Course | null>>(true);
  const fromTags = await cache.tags(['course:101']).get<Course>('course:101');
  expectType<Equal<typeof fromTags, Course | undefined>>(true);
  const dropped: number = await cache.flush();
  void dropped;

  // runWithTenant returns what its function returns
  const result = await Cache.runWithTenant(10, async () => {
    const current: TenantCache = Cache.tenant;
    const currentId: TenantId | undefined = Cache.currentTenantId;
    void currentId;
    return current.get<Course>('course:101');
  });
  expectType<Equal<typeof result, Course | undefined>>(true);

  // @ts-expect-error tenant ids are strings, numbers or bigints
  Cache.forTenant({ id: 10 });
}

function events() {
  const off: () => void = Cache.on('lock:timeout', (payload) => {
    expectType<Equal<typeof payload.waitedMs, number>>(true);
    const tenant: TenantId | undefined = payload.tenantId;
    void tenant;
  });
  off();

  Cache.on('write:skipped', ({ reason }) => {
    expectType<Equal<typeof reason, 'invalidated' | 'lock-lost' | 'callback-too-slow'>>(true);
  });

  // Async listeners are fine
  Cache.on('error', async ({ op, error }) => {
    const o: string = op;
    void [o, error];
  });

  // "*" gets the name and a payload that narrows on it
  Cache.on('*', (event, payload) => {
    if (event === 'set') {
      expectType<Equal<typeof payload, CacheEventMap['set']>>(true);
      const ttl: number = payload.ttl;
      void ttl;
    }
  });

  // @ts-expect-error unknown event name
  Cache.on('hits', () => {});
  // @ts-expect-error payload of "hit" has no waitedMs
  Cache.on('hit', (payload) => payload.waitedMs);
}

function configuration() {
  const config: Partial<CacheConfig> = {
    prefix: 'lms:',
    failurePolicy: 'fail-closed',
    onLockTimeout: 'stale',
    staleTtl: 600,
    tenantTag: false,
    logger: null,
    redis: { host: 'localhost', port: 6379, tls: false, commandTimeout: 1000 },
  };
  Cache.configure(config);
  createCache({ prefix: 'other:' });

  // An application's own node-redis client, whatever its options
  Cache.configure({ client: createClient({ RESP: 2, disableOfflineQueue: true }) });
  Cache.configure({ client: createClient() });

  // @ts-expect-error not a failure policy
  Cache.configure({ failurePolicy: 'ignore' });

  Cache.installShutdownHandlers({ signals: ['SIGTERM'], timeoutMs: 3000 });
}

function errors(err: unknown) {
  if (err instanceof LockTimeoutError) {
    const k: string = err.key;
    const ms: number = err.waitedMs;
    void [k, ms];
  }
  if (err instanceof CacheError) {
    const code: string = err.code;
    void code;
  }
  void [CacheConnectionError, SerializationError, CacheValidationError];
}

void [globalApi, tags, tenants, events, configuration, errors];
