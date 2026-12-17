# Campus API v1 compatibility

Run `node_modules/.bin/vitest run tests/contracts/baseline.spec.ts tests/contracts/transport.spec.ts --maxWorkers=1` from the repository root.

The [original v1 fixture](v1.ts) remains frozen at **210 operations**, including 114 commands and 96 reads. The tests check the original name, method, path and permission digest, the shared metadata and error schemas, and all 13 owners’ input and output schema digests. They hash canonical JSON with sorted object keys and preserve array order.

The two outlet reads have separate [consumer expectations](outlet-reads.ts). The [employee and operations fixture](experience.ts) records 14 more operations and the exact paths of approved optional fields. Both pin the owner, method, path, permission and input and output schema hashes. The baseline check verifies each revised schema first, rejects any newly required property and removes only the approved optional fields before comparing the original fingerprints. Updates to generated clients cannot change the compatibility fixtures. Changes to ownership, permissions, parameters or response shapes require explicit review with consumers.

| Read | Route | Required permission |
| --- | --- | --- |
| Outlet stock | `/api/v1/outlets/{id}/stock` | `food-ordering.getOutletStock` |
| Outlet benefits | `/api/v1/reports/outlets/{id}/benefits` | `reporting.getOutletBenefits` |

The optional `matchedLostReportId` on `reportWorkplaceItem` identifies the original loss. The [desk](../../apps/web/rmz-portal/src/support.tsx) supplies the report reference. [Workplace](../../services/workplace-services/src/employee-match.ts) checks the receiving desk, report and employee eligibility. The compatibility suite verifies the complete earlier request including `photoRef`, separately pins the expanded request and rejects a caller-supplied recipient.

The transport matrix now sends **226 initial requests and 105 repeat reads** through the SDK, Fastify gateway and internal service wrappers. Both layers recheck authority for each protected request. The valet PIN, food pickup code and parcel pickup code require fresh responses and cannot return a reusable validator. The other 102 reads support conditional requests. The five original raw requests bypass the current SDK. Two additional raw requests cover stock pagination and benefit snapshots, including missing authentication, invalid query fields and revoked permissions on conditional reads. Schema rejection tests exercise invalid dates, incomplete totals, stock bounds and undeclared fields.

Synthetic grants, ephemeral Ed25519 keys, an in-memory writer and example handlers isolate wire behaviour. Released binaries, live role assignments, business outcomes, durable effects, integrations and RMZ acceptance require separate evidence.
