# Contributing to cache-remember

Thanks for helping! Bug reports, documentation fixes, tests and features are all welcome.

- **Questions and ideas:** open an issue with the feature request form.
- **Bugs:** open an issue with the bug report form.
- **Security problems:** do **not** open a public issue; see [SECURITY.md](SECURITY.md).

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

For anything larger than a small fix, please **open an issue first** and describe what you want
to change. This matters most for:

- changes to the public API (`Cache`, `forTenant()`, `tags()`, events, error classes);
- changes to the Redis key layout or the stored value format, which affect existing caches;
- new runtime dependencies. The only one is `redis`, and we want to keep it that way.

Small fixes (typos, docs, a clear bug with a test) can go straight to a pull request.

## Development setup

You need **Node.js 22+**, **Docker** (with Compose) and **git**.

```bash
# 1. Fork the repository on GitHub, then:
git clone https://github.com/<your-username>/cache-remember.git
cd cache-remember
npm install

# 2. Start the test Redis servers (plain + ACL user on :6390, TLS on :6391)
npm run redis:up

# 3. Run the tests
npm test                  # unit + integration
npm run test:unit         # unit only, no Redis needed
npm run test:integration
npm run test:types        # type definitions, as a TypeScript service sees them
npm run test:watch        # re-run on change

# 4. When you are done
npm run redis:down
```

`examples/express-app.js` is a runnable service that is handy for trying changes by hand
(see the README).

## Making a change

1. Create a branch in your fork: `git switch -c fix/lock-release-timeout`.
2. Make the change, with tests:
   - **Unit tests** (`test/unit/`) for logic that needs no Redis.
   - **Integration tests** (`test/integration/`) for anything that talks to Redis. Prefer real
     Redis over mocks. Give each test its own namespace with `makeCache()` / `uniquePrefix()`
     from `test/integration/helpers.js`, so test files can run in parallel.
3. Update the documentation: the README for user-visible behaviour, and JSDoc for public methods.
4. Run `npm test` and make sure everything passes.
5. Push to your fork and open a pull request against `main`.

### Code guidelines

- Plain JavaScript (ES modules) with JSDoc types. Match the style of the surrounding code.
- The JSDoc **is** the published TypeScript types: `npm run build:types` generates `types/`
  from it. When you change a public signature, update its JSDoc and `test/types/usage.ts`,
  and run `npm run test:types`.
- Anything that must be atomic in Redis goes in a Lua script in `src/scripts/`. Pass every key
  a script touches in `KEYS` where possible, and document `KEYS`/`ARGV` at the top of the script.
- Only `src/drivers/RedisDriver.js` talks to Redis directly.
- Never swallow errors silently: report them through the `error` event and follow the failure
  policy (see "Failure policies" in the README).
- Think about concurrency: several processes run the same code against the same Redis. Explain
  in the pull request how your change behaves under races, and test it where you can.

## Pull request titles

We squash-merge pull requests, and the **pull request title becomes the commit message**. It
must follow [Conventional Commits](https://www.conventionalcommits.org/), because releases and
the changelog are generated from it. A check on the pull request verifies the title.

| Title | Meaning |
|---|---|
| `fix: release the lock when the callback times out` | bug fix (patch release) |
| `feat: add Cache.many()` | new feature (minor release) |
| `feat!: rename forTenant() to tenant()` | breaking change |
| `docs: explain stale reads` | documentation only |
| `test: cover tag flush races` | tests only |
| `refactor:`, `perf:`, `chore:`, `ci:`, `build:` | no user-visible change |

An optional scope is welcome: `fix(tags): ...`. Commits inside your branch can be named however
you like; only the title counts. Maintainers may edit the title before merging.

## Review and releases

A maintainer will review your pull request. CI must pass (unit and integration tests on Node 22
and 24). For first-time contributors, a maintainer has to approve the CI run first.

Releases are automated (see "Releasing" in the README). Once your change is merged, it ships in
the next release.

## License

By contributing, you agree that your contributions are licensed under the project's
[MIT License](LICENSE).
