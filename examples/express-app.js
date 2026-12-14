/**
 * Example: a course service using cache-remember with Express.
 *
 *   npm run redis:up
 *   REDIS_PORT=6390 REDIS_TLS=false CACHE_PREFIX=lms-example: npm run example
 *
 *   curl localhost:3000/tenants/10/courses/101         # miss, then hit
 *   curl -X PUT localhost:3000/tenants/10/courses/101 -H 'content-type: application/json' -d '{"title":"Algebra II"}'
 *   curl -X POST localhost:3000/tenants/10/cache/flush # drop everything cached for tenant 10
 *   curl localhost:3000/plans                          # global (not tenant-scoped) data
 */
import express from 'express';
import { Cache, LockTimeoutError } from '../src/index.js'; // in a service: from 'cache-remember'

// ---- A stand-in for the database ---------------------------------------------
const db = {
  courses: new Map([
    ['10:101', { id: 101, tenantId: 10, title: 'Algebra', chapters: 12 }],
    ['10:102', { id: 102, tenantId: 10, title: 'Geometry', chapters: 9 }],
    ['11:101', { id: 101, tenantId: 11, title: 'Physics', chapters: 15 }],
  ]),
  async findCourse(tenantId, id) {
    await new Promise((r) => setTimeout(r, 150)); // a slow query
    return this.courses.get(`${tenantId}:${id}`) ?? null;
  },
  async listCourses(tenantId) {
    await new Promise((r) => setTimeout(r, 300));
    return [...this.courses.values()].filter((c) => c.tenantId === tenantId);
  },
  async updateCourse(tenantId, id, changes) {
    const course = this.courses.get(`${tenantId}:${id}`);
    if (!course) return null;
    Object.assign(course, changes);
    return course;
  },
};

// ---- Observability: plug in pino / prom-client / OpenTelemetry here -----------
const counters = {};
Cache.on('*', (event) => {
  counters[event] = (counters[event] ?? 0) + 1;
});
Cache.on('tag:flush', ({ tags, count }) => console.log(`invalidated ${count} entries for`, tags));

const app = express();
// Body parsing (and, in a real service, authentication) run BEFORE the tenant
// middleware: stream-based middleware registered after it can lose the
// AsyncLocalStorage context.
app.use(express.json());

// ---- Tenant routes -------------------------------------------------------------
// Every handler below this middleware can use Cache.tenant. Keys and tags are
// scoped to the tenant automatically, so they are written without it.
//
// The demo takes the tenant from the URL. In a real service take it from the
// authenticated session (req.user.tenantId): the cache keeps tenants apart,
// but it does not decide who may act as which tenant.
const tenants = express.Router({ mergeParams: true });
tenants.use((req, _res, next) => Cache.runWithTenant(Number(req.params.tenantId), next));
app.use('/tenants/:tenantId', tenants);

tenants.get('/courses/:id', async (req, res, next) => {
  const tenantId = Cache.currentTenantId;
  const id = Number(req.params.id);
  try {
    // Stored as "tenant:<id>:course:<id>", tagged "tenant:<id>:course:<id>" and "tenant:<id>".
    const course = await Cache.tenant
      .tags([`course:${id}`])
      .remember(Cache.key('course', id), 300, () => db.findCourse(tenantId, id));
    // A cached null is a cached "not found": no repeated queries for missing ids.
    if (course === null) return res.status(404).json({ error: 'Course not found' });
    res.json(course);
  } catch (err) {
    next(err);
  }
});

tenants.get('/courses', async (req, res, next) => {
  const tenantId = Cache.currentTenantId;
  try {
    const courses = await Cache.tenant.tags(['courses']).remember('courses', 120, () => db.listCourses(tenantId));
    res.json(courses);
  } catch (err) {
    next(err);
  }
});

tenants.put('/courses/:id', async (req, res, next) => {
  const tenantId = Cache.currentTenantId;
  const id = Number(req.params.id);
  try {
    // 1. Write the database first, 2. then invalidate. The reverse order lets
    // a reader cache the old row again between the two steps.
    const course = await db.updateCourse(tenantId, id, { title: req.body.title });
    if (!course) return res.status(404).json({ error: 'Course not found' });
    // Only this tenant's entries: other tenants' course <id> stays cached.
    await Cache.tenant.tags([`course:${id}`, 'courses']).flush();
    res.json(course);
  } catch (err) {
    next(err);
  }
});

tenants.post('/cache/flush', async (_req, res, next) => {
  try {
    res.json({ invalidated: await Cache.tenant.flush() });
  } catch (err) {
    next(err);
  }
});

// ---- Global data: no tenant ----------------------------------------------------
app.get('/plans', async (_req, res, next) => {
  try {
    res.json(await Cache.remember('plans', 3600, async () => ['free', 'pro', 'enterprise']));
  } catch (err) {
    next(err);
  }
});

app.get('/metrics/cache', (_req, res) => res.json({ ready: Cache.isReady, counters }));

app.use((err, _req, res, _next) => {
  if (err instanceof LockTimeoutError) {
    // Another instance is still computing this value: ask the client to retry.
    return res.status(503).set('Retry-After', '1').json({ error: 'Busy, retry shortly' });
  }
  console.error(err);
  res.status(500).json({ error: 'Internal error' });
});

// ---- Startup and graceful shutdown --------------------------------------------
try {
  await Cache.connect({ timeoutMs: 3000 });
} catch (err) {
  // Under fail-open the service can start without Redis; it will reconnect.
  console.warn('Redis not ready at startup, continuing without cache:', err.message);
}

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => console.log(`course service on http://localhost:${port}`));

async function shutdown(signal) {
  console.log(`${signal}: draining HTTP, then closing Redis`);
  server.close(async () => {
    await Cache.disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
