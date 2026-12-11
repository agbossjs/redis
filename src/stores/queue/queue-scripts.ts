import { RedisScript } from "../../connection/scripts.js";

/**
 * The scripts of `RedisChildExecutionQueueRepository` (agbossjs/agboss#693). A child is one hash
 * (`KEYS[1]` of save and complete); the queued ones are one sorted set — score `−depth`, member
 * `<queuedAt as 17 digits><the child's row id>` — so its first member is the deepest, then the
 * longest waiting (equal scores sort by member); a tree's children are one set of row ids, what
 * `deleteAll` removes. For the depth (agbossjs/agboss#485) every script that moves a row keeps two
 * more: the queued members again, each scored 0 — so the first is the longest waiting of all —, and
 * the running rows' keys. The statuses are `ExecutionRecordStatus`'s values.
 */

/**
 * Whether a claiming build may take the child in `row` (#1465, ADR-0043), the rule of the core's `mayClaim`, read in the
 * claim's own script so that it holds at the instant of the claim: `from` is the place in ARGV where the claimer's
 * eligibility starts — `0` (no filter) or `1`, then its rank, then the allowed `(snapshotHash, entryKey)` pairs, flat. A row with
 * no `snapshotHash` is not filtered; one that names a snapshot is taken only with a rank (a number) not above the claimer's and an
 * `entryKey` that makes a pair with its `snapshotHash` — a row without a rank or without a launch point is never taken.
 */
const ELIGIBLE_LUA = `local function eligible(row, from)
  if ARGV[from] ~= '1' then return true end
  local build = redis.call('HMGET', row, 'snapshotHash', 'buildSequence', 'entryKey')
  if build[1] == false then return true end
  local rank = tonumber(build[2])
  if rank == nil or rank > tonumber(ARGV[from + 1]) or build[3] == false then return false end
  for at = from + 2, #ARGV, 2 do
    if ARGV[at] == build[1] and ARGV[at + 1] == build[3] then return true end
  end
  return false
end
`;

/**
 * A save: KEYS row, the queue this child belongs on (the general one, or the isolated workers'), the tree's set, the queued by
 * time, the running, the other queue, the tree's cached marks; ARGV the row id, the queue member, −depth, the claim a
 * requeue names (`claimedAt` ms; empty, which no stored claim equals: none), the wake-up channel, then the fields as name/value
 * pairs. Saved when the child is new, paused (resumed), or running under exactly that claim (its
 * worker lost its lease); 1 when saved, 0 when the child is already there and may not be saved again. A save publishes on the channel (agbossjs/agboss#777):
 * inside the script, so the message goes out once the row is written, and only then. A requeue replaces the whole row, so it
 * writes the build's four fields from the new one (#1465). **A tree whose marks say it is erased (`e` = `1`, #1471, decisions
 * 25 & 46) takes no child**: -1, nothing written (never 0, which is "already there").
 */
export const SAVE = new RedisScript(`
if redis.call('HGET', KEYS[7], 'e') == '1' then return -1 end
local status = redis.call('HGET', KEYS[1], 'status')
if status then
  local claim = redis.call('HGET', KEYS[1], 'claimedAt')
  local requeued = status == 'paused' or (status == 'running' and claim == ARGV[4])
  if not requeued then return 0 end
  local member = redis.call('HGET', KEYS[1], 'member')
  if member then
    redis.call('ZREM', KEYS[2], member)
    redis.call('ZREM', KEYS[6], member)
    redis.call('ZREM', KEYS[4], member)
  end
  redis.call('SREM', KEYS[5], KEYS[1])
end
redis.call('DEL', KEYS[1])
redis.call('HSET', KEYS[1], 'member', ARGV[2], unpack(ARGV, 6))
redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2])
redis.call('ZADD', KEYS[4], 0, ARGV[2])
redis.call('SADD', KEYS[3], ARGV[1])
redis.call('PUBLISH', ARGV[5], 'queued')
return 1
`);

/** The length of the member's time part: `queuedAt` + 8.64e15 ms, 17 digits (any `Date`). */
export const QUEUED_AT_DIGITS = 17;

/**
 * A claim: KEYS the general queue, the queued by time, the running; ARGV the key prefix of the rows, the instance, now (ms), then the
 * claimer's eligibility (`ELIGIBLE_LUA`). The first
 * member whose child is not excluded from this instance (`excludeInstanceId`, `OtherWorker`, #1286: it stays queued
 * for another instance) and which the claimer may take (#1465: it stays queued for a build that can) is taken off the queue
 * and its row marked running for this instance; the row as
 * name/value pairs, or nil when nothing is queued for it. A member whose row is gone is dropped. The isolated
 * workers' children are on a queue of their own (`CLAIM_ISOLATED`): never claimed here.
 */
export const CLAIM = new RedisScript(`${ELIGIBLE_LUA}
local at = 0
while true do
  local first = redis.call('ZRANGE', KEYS[1], at, at)
  if #first == 0 then return false end
  local row = ARGV[1] .. string.sub(first[1], ${String(QUEUED_AT_DIGITS + 1)})
  local fields = redis.call('HMGET', row, 'status', 'excludeInstanceId')
  if fields[1] ~= 'queued' then
    redis.call('ZREM', KEYS[1], first[1])
    redis.call('ZREM', KEYS[2], first[1])
  elseif fields[2] == ARGV[2] or not eligible(row, 4) then
    at = at + 1
  else
    redis.call('ZREM', KEYS[1], first[1])
    redis.call('ZREM', KEYS[2], first[1])
    redis.call('HSET', row, 'status', 'running', 'instanceId', ARGV[2], 'claimedAt', ARGV[3])
    redis.call('HDEL', row, 'member')
    redis.call('SADD', KEYS[3], row)
    return redis.call('HGETALL', row)
  end
end
`);

/**
 * The isolated workers' queued children (#1286b): KEYS their queue; ARGV the key prefix of the rows, the limit, then the claimer's
 * eligibility (`ELIGIBLE_LUA`) — each queued child's row the claimer may take as name/value pairs, the deepest first, then the
 * longest waiting, at most the limit. A read: nothing is claimed.
 */
export const QUEUED_ISOLATED = new RedisScript(
  `${ELIGIBLE_LUA}
local found = {}
local at = 0
while #found < tonumber(ARGV[2]) do
  local member = redis.call('ZRANGE', KEYS[1], at, at)
  if #member == 0 then break end
  local row = ARGV[1] .. string.sub(member[1], ${String(QUEUED_AT_DIGITS + 1)})
  if redis.call('HGET', row, 'status') == 'queued' and eligible(row, 3) then found[#found + 1] = redis.call('HGETALL', row) end
  at = at + 1
end
return found
`,
  true,
);

/**
 * The targeted claim of an isolated worker's child (#1286b): KEYS the row, the isolated queue, the queued by time, the running;
 * ARGV the instance, now (ms), then the claimer's eligibility (`ELIGIBLE_LUA`). Claimed only when it is queued with that
 * placement and the claimer may take it (#1465) — running for this instance, taken off both
 * queues; its row as name/value pairs, or nil. Of two forks of one child exactly one gets it.
 */
export const CLAIM_ISOLATED = new RedisScript(`${ELIGIBLE_LUA}
local row = redis.call('HMGET', KEYS[1], 'status', 'placement', 'member')
if row[1] ~= 'queued' or row[2] ~= 'isolated-worker' or not eligible(KEYS[1], 3) then return false end
if row[3] then
  redis.call('ZREM', KEYS[2], row[3])
  redis.call('ZREM', KEYS[3], row[3])
end
redis.call('HSET', KEYS[1], 'status', 'running', 'instanceId', ARGV[1], 'claimedAt', ARGV[2])
redis.call('HDEL', KEYS[1], 'member')
redis.call('SADD', KEYS[4], KEYS[1])
return redis.call('HGETALL', KEYS[1])
`);

/**
 * A withdrawal (#1286a): KEYS the row, the general queue, the isolated queue, the queued by time, the tree's set; ARGV the row
 * id. Only a child still queued — its row and its queue entries removed, atomically with a claim, which marks the row running
 * first: 1 when this call removed it, 0 when it is not queued.
 */
export const WITHDRAW = new RedisScript(`
local row = redis.call('HMGET', KEYS[1], 'status', 'member')
if row[1] ~= 'queued' then return 0 end
if row[2] then
  redis.call('ZREM', KEYS[2], row[2])
  redis.call('ZREM', KEYS[3], row[2])
  redis.call('ZREM', KEYS[4], row[2])
end
redis.call('SREM', KEYS[5], ARGV[1])
redis.call('DEL', KEYS[1])
return 1
`);

/**
 * A completion: KEYS the row, the running; ARGV the instance, the end's status, now (ms), the failure (empty: none) — only
 * this instance's running child; 1 when ended.
 */
export const COMPLETE = new RedisScript(`
local row = redis.call('HMGET', KEYS[1], 'status', 'instanceId')
if row[1] ~= 'running' or row[2] ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'status', ARGV[2], 'endedAt', ARGV[3])
redis.call('SREM', KEYS[2], KEYS[1])
if ARGV[4] ~= '' then redis.call('HSET', KEYS[1], 'failure', ARGV[4]) else redis.call('HDEL', KEYS[1], 'failure') end
return 1
`);

/**
 * A tree's end: KEYS its set, the queue, the queued by time, the running, the isolated queue; ARGV the rows' prefix — every row and
 * queue entry gone; the number of rows removed (an erasure reports it, #1471).
 */
export const DELETE_TREE = new RedisScript(`
local rows = 0
for _, id in ipairs(redis.call('SMEMBERS', KEYS[1])) do
  local row = ARGV[1] .. id
  local member = redis.call('HGET', row, 'member')
  if member then
    redis.call('ZREM', KEYS[2], member)
    redis.call('ZREM', KEYS[3], member)
    redis.call('ZREM', KEYS[5], member)
  end
  redis.call('SREM', KEYS[4], row)
  rows = rows + redis.call('DEL', row)
end
redis.call('DEL', KEYS[1])
return rows
`);

/**
 * The depth (agbossjs/agboss#485): KEYS the queued by time — every queued member, the isolated workers' too —, the running —
 * the queued count, the running count and the longest-waiting queued member (false: none), in one round trip.
 */
export const DEPTH = new RedisScript(
  `
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0)
return { redis.call('ZCARD', KEYS[1]), redis.call('SCARD', KEYS[2]), oldest[1] or false }
`,
  true,
);
