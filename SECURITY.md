# Security policy

## Supported versions

Security fixes are released for the latest published version. While the project is at 0.x,
that means the latest `0.y` minor release. Upgrade to it to receive fixes.

## Reporting a vulnerability

**Please do not report security problems in public issues, discussions or pull requests.**

Report them privately through GitHub:
[**Report a vulnerability**](https://github.com/satheeshs365/cache-remember/security/advisories/new)
(Security tab → "Report a vulnerability").

Please include:

- the affected version(s);
- a description of the problem and its impact;
- steps or code to reproduce it;
- any ideas for a fix.

You should get a first response within **7 days**. We will keep you updated, agree on a
disclosure date with you, and credit you in the advisory unless you prefer otherwise.

## Scope

Examples of what we treat as security issues in this library:

- one tenant reading, writing or invalidating another tenant's entries through `forTenant()` or
  `Cache.tenant`, or global code reaching tenant data;
- key or tag injection that reaches entries outside the intended namespace or scope;
- lock handling that lets a process delete or overwrite another process's lock or entry;
- credentials (`REDIS_PASSWORD`, AUTH tokens) leaking into logs, events or errors;
- TLS settings that are weaker than documented.

Problems in Redis or ElastiCache themselves, or in applications that cache untrusted data
without validation, are outside this project's scope. Report those to their maintainers.
