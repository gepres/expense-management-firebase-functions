import { test } from "node:test";
import assert from "node:assert/strict";
import { PendingSnapshot, STUCK_AFTER_MS, sweepPendingBalances } from "../services/balance-sweep";

const NOW = Date.UTC(2026, 11, 18, 15, 0, 0);

function deps(snapshots: PendingSnapshot[], projection: () => Promise<number>) {
  const calls = { read: 0, projection: 0 };
  return {
    calls,
    deps: {
      readPending: async () => snapshots[Math.min(calls.read++, snapshots.length - 1)],
      runProjection: async () => {
        calls.projection++;
        return projection();
      },
      now: () => NOW,
    },
  };
}

test("sin pendientes no llama a la API", async () => {
  const { calls, deps: d } = deps([{ count: 0, oldestCreatedMs: null, errors: 0 }], async () => 200);
  const result = await sweepPendingBalances(d);
  assert.deepEqual(result, { outcome: "idle", errors: 0 });
  assert.equal(calls.projection, 0);
});

test("con pendientes llama una vez a la API y confirma que se aplicaron", async () => {
  const { calls, deps: d } = deps([
    { count: 2, oldestCreatedMs: NOW - 60_000, errors: 0 },
    { count: 0, oldestCreatedMs: null, errors: 0 },
  ], async () => 201);
  const result = await sweepPendingBalances(d);
  assert.deepEqual(result, { outcome: "applied", before: 2, after: 0, status: 201, errors: 0 });
  assert.equal(calls.projection, 1);
});

test("un pendiente reciente que sigue tras el barrido no se reporta como atascado", async () => {
  const { deps: d } = deps([
    { count: 1, oldestCreatedMs: NOW - 30_000, errors: 0 },
    { count: 1, oldestCreatedMs: NOW - 30_000, errors: 0 },
  ], async () => 200);
  const result = await sweepPendingBalances(d);
  assert.equal(result.outcome, "applied");
});

test("un pendiente antiguo que sobrevive al barrido se reporta como atascado", async () => {
  const oldest = NOW - STUCK_AFTER_MS - 1;
  const { deps: d } = deps([
    { count: 1, oldestCreatedMs: oldest, errors: 1 },
    { count: 1, oldestCreatedMs: oldest, errors: 1 },
  ], async () => 200);
  const result = await sweepPendingBalances(d);
  assert.deepEqual(result, {
    outcome: "stuck", before: 1, after: 1, oldestAgeMs: STUCK_AFTER_MS + 1, status: 200, errors: 1,
  });
});

test("una respuesta no exitosa de la API se informa como fallo", async () => {
  const { calls, deps: d } = deps([{ count: 3, oldestCreatedMs: NOW, errors: 0 }], async () => 401);
  const result = await sweepPendingBalances(d);
  assert.deepEqual(result, { outcome: "failed", before: 3, status: 401, reason: "HTTP 401", errors: 0 });
  assert.equal(calls.read, 1);
});

test("un error de red se informa como fallo sin estado HTTP", async () => {
  const { deps: d } = deps([{ count: 1, oldestCreatedMs: NOW, errors: 0 }], async () => {
    throw new Error("The operation was aborted due to timeout");
  });
  const result = await sweepPendingBalances(d);
  assert.equal(result.outcome, "failed");
  assert.equal(result.outcome === "failed" && result.status, null);
});
