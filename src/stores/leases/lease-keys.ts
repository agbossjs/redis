import type { ExecutionTree } from "@agboss/core";
import { keyOf } from "../../connection/scripts.js";

/** The keys of a tree's lease and of its cached marks (D6, #1321e), shared with the child queue's save, which reads the mark of erasure. */

/** The channel every push of marks is signalled on (D6): its message is the tree's lease key. */
export const marksChannelOf = (keyPrefix: string): string => `${keyPrefix}lease-marks`;

/** The key of the tree's cached marks. */
export const marksKeyOf = (keyPrefix: string, tree: ExecutionTree): string =>
  keyOf(keyPrefix, "lease-marks", tree.tenantId, tree.rootExecutionId);

/** The key of the tree's lease hash. */
export const leaseKeyOf = (keyPrefix: string, tenantId: string, rootExecutionId: string): string =>
  keyOf(keyPrefix, "lease", tenantId, rootExecutionId);
