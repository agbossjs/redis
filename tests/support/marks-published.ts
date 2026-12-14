import type { ExecutionTree } from "@agboss/core";
import type { RedisConnection } from "../../src/index.js";
import { leaseKeyOf, marksChannelOf } from "../../src/stores/leases/lease-keys.js";

/** Published after the act: a message no tree's push ever is (a lease key is the prefix, `lease:` and a JSON array). */
const SENTINEL = "sentinel";

/**
 * The messages `act` published on the marks' channel of `connection`'s prefix (D6, agbossjs/redis#59): those received
 * before a sentinel published after it. The absence of a message is proved by order, never by a wait — a channel
 * delivers in order, so whatever `act` published came before the sentinel.
 */
export async function marksMessagesDuring(
  connection: RedisConnection,
  act: () => Promise<void>,
): Promise<string[]> {
  const channel = marksChannelOf(connection.keyPrefix);
  const subscriber = connection.subscriber();
  await subscriber.connect();
  const messages: string[] = [];
  let sentinelSeen: () => void = () => undefined;
  const sentinel = new Promise<void>((resolve) => (sentinelSeen = resolve));
  await subscriber.subscribe(channel, (message) => {
    if (message === SENTINEL) sentinelSeen();
    else messages.push(message);
  });
  try {
    await act();
    await connection.native.publish(channel, SENTINEL);
    await sentinel;
  } finally {
    await subscriber.close();
  }
  return messages;
}

/** How many times `tree`'s marks were pushed while `act` ran (#1596, `ClusterLeaseSet.marksPublishedDuring`). */
export async function marksPublishedDuring(
  connection: RedisConnection,
  tree: ExecutionTree,
  act: () => Promise<void>,
): Promise<number> {
  const leaseKey = leaseKeyOf(connection.keyPrefix, tree.tenantId, tree.rootExecutionId);
  const messages = await marksMessagesDuring(connection, act);
  return messages.filter((message) => message === leaseKey).length;
}
