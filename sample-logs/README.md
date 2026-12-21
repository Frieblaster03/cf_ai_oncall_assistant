# sample-logs

Realistic, fake incident output. Paste a file's contents into an incident as-is.
The files carry no comments on purpose: anything in them reaches the model.

| File | Scenario | Stack |
|---|---|---|
| `01-redis-timeout-checkout.log` | checkout-api p99 spike + 504s, Redis pool exhausted | Node.js / ioredis |
| `02-redis-timeout-cart.log` | cart-service 503s, Jedis pool exhausted | Java / Jedis |
| `03-k8s-crashloop-oomkilled.log` | search-indexer CrashLoopBackOff, OOMKilled (exit 137) | Kubernetes / JVM |
| `04-failed-deploy-imagepull.log` | helm upgrade failed, ImagePullBackOff (image never pushed) | Helm / GHCR |
| `05-postgres-conn-refused.log` | billing-worker ECONNREFUSED, Postgres pod Pending | Node.js / Postgres |
| `06-tls-cert-expired.log` | partner webhooks failing, x509 expired, cert-manager DNS-01 | cert-manager |

**Memory demo:** paste `01` into a first incident and resolve it (e.g. "Raised the ioredis
connection pool size from 10 to 50 and set commandTimeout to 2s"). Then paste `02` into a
second incident: it should recall the first. `01` and `02` are the only matching pair;
the rest are negative controls (asserted in `test/signatures.test.ts`).
`scripts/memory-demo.mjs` automates this.
