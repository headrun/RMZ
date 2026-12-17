# Local performance checks

From the repository root, run the deterministic checks and a separate local measurement.

```sh
node_modules/.bin/vitest run tests/performance --maxWorkers=1
NODE_ENV=test node_modules/.bin/tsx tests/performance/run.ts
```

The CLI runs three groups of four simultaneous requests through Fastify injection. The runner allows at most four groups. It accepts no destination or workload profile. It uses the actual gateway, local Ed25519 grants, an in-memory grant reader, three domain services, a synthetic credential adapter and the POS simulator. There is no listener, network traffic, cloud resource or paid dependency. Fixture provisioning, signing, menu sync and cart quotes happen before timing.

| [§10.2](../../docs/MASTER_PLAN.md#102-performance-testing) journey | Local measured endpoint | Expected result | Reference p95 |
|---|---|---|---:|
| W-14 gate decision | validateCampusPass | Gate validation of a fresh synthetic employee presentation | 300 ms |
| W-05 routine read | getBookingSlot | Correct slot returned | 500 ms |
| W-05 order submission | placeFoodOrder | Correct outlet and amount awaiting funding | 1,000 ms |
| W-05 booking submission | createBookingHold | Matching slot and booking held | 1,000 ms |

The outer clock starts immediately before injection and ends after checking the HTTP status, correlation ID, output schema and business result. The internal clock spans service dispatch only. Nearest-rank p95 includes every attempt, with successful requests also reported separately. The error fraction divides non-200, wrong-result and thrown attempts by all attempted requests. Pre-dispatch denials count toward failures and have no internal duration. Throughput divides total attempts by wall time across the batches. The CLI exits unsuccessfully for any failed attempt. The tests verify arithmetic and behaviour independently of host speed.

## Planning larger runs

`population()` yields 200,000 unique synthetic people across 100 tenants and two campuses. The tests enumerate this population in memory. Only the small selected group is provisioned for injection. `planWorkloads` requires explicit version, environment, burst and soak durations, error fraction and per-journey RPS and concurrency. It models additional client polling and analytics separately. `arrivals` generates deterministic timestamps and actor selections without executing requests. Stress scales every offered rate by 1.5 and rounds concurrency ceilings up to whole workers. Each finite stream schedules only whole requests due within the window.

RMZ still needs to agree on the peak mix, environment, clocks, data and thresholds. Small in-process samples cannot establish capacity, full checkout or booking confirmation. Run authorised k6 peak, burst, soak, separate stress and recovery exercises later with all 13 databases, actual provider timing, site networks, polling, contention, heavy exports, cache outage, backups and regional recovery. Retain the evidence in [§10.2](../../docs/MASTER_PLAN.md#102-performance-testing), including grant revocation, duplicate-effect checks, system saturation, queue age, data loss and recovery time.
