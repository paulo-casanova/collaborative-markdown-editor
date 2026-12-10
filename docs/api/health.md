# Health Probe API Specification (`GET /api/v1/health`)

The health check endpoint provides real-time operational status, database connectivity, storage capacity, and system latency metrics for orchestrators (Kubernetes liveness/readiness probes, AWS ALB health checks, and Docker container healthchecks).

## Endpoint Overview

* **Path:** `/api/v1/health`
* **Method:** `GET`
* **Authentication:** None (Public / Unauthenticated)
* **Default Port:** `8080` (or configured `--port`)

---

## Response Status Codes

| HTTP Status | Description | Condition |
| :--- | :--- | :--- |
| `200 OK` (`"status": "healthy"`) | System Healthy | PostgreSQL is connected, storage is writable, and no collaborative rooms have failed to flush. |
| `200 OK` (`"status": "degraded"`) | Transiently Degraded | Database and storage health checks pass, but one or more rooms have failed to flush within `storage.flush_failure_grace_seconds` (default `600`s). Keeping HTTP `200` prevents orchestrator liveness probes from killing the process and discarding unflushed in-memory edits while `PersistenceWorker` retries. |
| `503 Service Unavailable` (`"status": "unhealthy"`) | System Unhealthy | PostgreSQL is unavailable/disconnected, storage is unconfigured or failing health checks, or failed room flushes have persisted for at least `storage.flush_failure_grace_seconds`. |

---

## Response Schema (`application/json`)

```json
{
  "status": "healthy",
  "version": "0.1.0",
  "uptime_seconds": 12,
  "database": {
    "status": "connected",
    "latency_ms": 0.78
  },
  "storage": {
    "status": "writable",
    "backend": "posix",
    "free_bytes": 107374182400
  },
  "persistence": {
    "status": "running",
    "total_flushes": 42,
    "total_snapshots": 10,
    "total_evictions": 5,
    "dirty_rooms_failed_flush": [],
    "oldest_failed_flush_seconds": 0,
    "flush_failure_grace_seconds": 600,
    "flush_failure_grace_exceeded": false
  },
  "active_collab_rooms": 0
}
```

### Field Definitions

* `status` (`string`): Overall system operational status: `"healthy"`, `"degraded"`, or `"unhealthy"`.
* `version` (`string`): Application semantic version string.
* `uptime_seconds` (`integer`): Number of seconds elapsed since server startup.
* `database` (`object`):
  * `status` (`string`): `"connected"`, `"disconnected"`, `"unavailable"`, or `"error"`.
  * `latency_ms` (`number`): Round-trip execution latency of a lightweight `SELECT 1;` query.
* `storage` (`object`):
  * `status` (`string`): `"writable"`, `"degraded"`, `"error"`, or `"unconfigured"`.
  * `free_bytes` (`integer`): Available disk space on the storage filesystem mount.
* `persistence` (`object`):
  * `dirty_rooms_failed_flush` (`string[]`): Document IDs of rooms whose most recent flush failed and are pending retry.
  * `oldest_failed_flush_seconds` (`integer`): Seconds elapsed since the oldest currently-failing room first failed to flush (`0` when none).
  * `flush_failure_grace_seconds` (`integer`): Configured grace window (`storage.flush_failure_grace_seconds`) before persistent flush failures escalate `/api/v1/health` from `200` (`"degraded"`) to `503` (`"unhealthy"`).
  * `flush_failure_grace_exceeded` (`boolean`): `true` once `oldest_failed_flush_seconds` reaches or exceeds `flush_failure_grace_seconds`.
* `active_collab_rooms` (`integer`): Number of active collaborative document rooms currently loaded in memory.

---

## Usage Examples

### Manual Query via cURL
```bash
curl -i http://localhost:8080/api/v1/health
```

### Dockerfile Healthcheck Probe
```dockerfile
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:8080/api/v1/health || exit 1
```
