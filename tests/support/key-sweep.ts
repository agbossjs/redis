import type { RedisConnection } from "../../src/index.js";

/** One key a test's server holds, read raw — not through a store — as the erasure's proof reads it (agbossjs/agboss#1472). */
export interface SweptKey {
  /** The key without the test's prefix. */
  readonly key: string;
  /** The kind of key: its name up to the first `:`. */
  readonly kind: string;
  readonly type: string;
  /** A hash's field names; empty for another type. */
  readonly fields: readonly string[];
  /** Every text the key holds — names, values, members — joined: what a canary is looked for in. */
  readonly text: string;
}

/**
 * Every key under the test's own prefix, read raw (`SCAN` is the test's tool, never a store's: the
 * stores run none). A set's members, a sorted set's members with scores and a string's value are
 * `text` as a hash's names and values are.
 */
export async function sweepKeys(connection: RedisConnection): Promise<SweptKey[]> {
  const prefix = connection.keyPrefix;
  const found: SweptKey[] = [];
  for await (const batch of connection.native.scanIterator({ MATCH: `${prefix}*`, COUNT: 500 })) {
    for (const full of batch) found.push(await readKey(connection, prefix, full));
  }
  return found.sort((a, b) => a.key.localeCompare(b.key));
}

async function readKey(
  connection: RedisConnection,
  prefix: string,
  full: string,
): Promise<SweptKey> {
  const client = connection.native;
  const type = await client.type(full);
  const key = full.slice(prefix.length);
  const kind = key.split(":")[0] ?? "";
  const named = (fields: readonly string[], parts: readonly string[]): SweptKey => ({
    ...{ key, kind, type, fields },
    text: [full, ...parts].join("\n"),
  });
  if (type === "hash") {
    const hash = await client.hGetAll(full);
    return named(Object.keys(hash), Object.entries(hash).flat());
  }
  if (type === "set") return named([], await client.sMembers(full));
  if (type === "zset") {
    const members = await client.zRangeWithScores(full, 0, -1);
    return named(
      [],
      members.flatMap((one) => [one.value, String(one.score)]),
    );
  }
  return named([], [(await client.get(full)) ?? ""]);
}
