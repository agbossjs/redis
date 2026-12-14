import type { RawRow } from "@agboss/core/testing/contracts";
import type { ErasureContractTarget } from "@agboss/core/testing/contracts";
import type { RedisConnection } from "../../src/index.js";
import { RedisChildExecutionQueueRepository } from "../../src/index.js";
import { RecordingLogger } from "./recording-logger.js";
import { sweepKeys, type SweptKey } from "./key-sweep.js";
import { connectionOf, leasesOf, type TestKeySpace } from "./redis-store.js";

/** The columns a raw row of a key family has, besides a hash's own fields: what the data map names for sets, sorted sets and strings. */
const cellsOf = (key: SweptKey, hash: Readonly<Record<string, string>>): Record<string, string> => {
  if (key.type === "hash") return { ...hash };
  const lines = key.text.split("\n").slice(1);
  if (key.type === "set") return { member: lines.join("\n") };
  if (key.type === "zset")
    return {
      member: lines.filter((_, at) => at % 2 === 0).join("\n"),
      score: lines.filter((_, at) => at % 2 === 1).join("\n"),
    };
  return { value: lines.join("\n") };
};

/** The tenant and the root a key's name carries (`kind:["tenant","root"]`), as the columns the data map gives them. */
const nameCellsOf = (key: SweptKey): Record<string, string> => {
  if (!["lease", "lease-marks", "children-of"].includes(key.kind)) return {};
  const parts: unknown = JSON.parse(key.key.slice(key.kind.length + 1));
  const [tenant, root] = Array.isArray(parts) ? (parts as string[]) : [];
  return { tenant_id: tenant ?? "", root_execution_id: root ?? "" };
};

/** Every key of the space as a raw row, never through a store: the key family is the collection (#1472). */
async function rawRowsOf(connection: RedisConnection): Promise<readonly RawRow[]> {
  const rows: RawRow[] = [];
  for (const key of await sweepKeys(connection)) {
    const hash =
      key.type === "hash" ? await connection.native.hGetAll(connection.keyPrefix + key.key) : {};
    rows.push({ collection: key.kind, cells: { ...nameCellsOf(key), ...cellsOf(key, hash) } });
  }
  return rows;
}

/**
 * The erasure contract's target for Redis (agbossjs/agboss#1472): the lease store and the child queue over one key space, the
 * lease store beside the database's (the core's SQLite) it mirrors into, whose rows are swept with the keys
 * (agbossjs/redis#59, #1596: the core declares that store's data map beside Redis's, `databaseDataMap()`); the fencing contracts are not here. Needs a durable
 * server with no eviction: under `RedisDurabilityOptOut` the flag `e` is outside the guarantee (decision 46).
 */
export const redisErasure = (space: TestKeySpace): ErasureContractTarget => ({
  name: "Redis",
  reset: () => space.reset(),
  world: async (seam) => {
    const connection = await connectionOf(space);
    space.idle.push(connection);
    return {
      stores: {
        leases: leasesOf(space, connection, seam),
        childQueue: new RedisChildExecutionQueueRepository(
          connection,
          seam.clock,
          seam.application,
          new RecordingLogger(),
        ),
      },
      rawRows: async () => [...(await rawRowsOf(connection)), ...space.keptIds.databaseRows()],
    };
  },
});
