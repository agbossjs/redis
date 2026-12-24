/**
 * agbossjs/agboss#928 — a socket that died without a word is replaced: a command that timed out with nothing answered since it
 * was issued, on the connection that was up then and still is, destroys the client and connects it again, once. A server
 * that answered anything meanwhile, a client that is reconnecting already and one its owner closes are left alone.
 */
import { SimpleError, TimeoutError, TimeoutReadError } from "@redis/client";
import { describe, expect, it } from "vitest";
import { DeadSocketWatch, type ReplaceableClient } from "../../src/connection/dead-socket.js";
import type { RedisClient } from "../../src/connection/redis-client.js";
import { timedClientOf } from "../../src/connection/timed-client.js";

/** A client that records what is done to it; its events are raised by the test. */
class FakeClient implements ReplaceableClient {
  isOpen = true;
  readonly calls: string[] = [];
  readonly #listeners = new Map<string, () => void>();

  on(event: string, listener: () => void): void {
    this.#listeners.set(event, listener);
  }

  raise(event: "connect" | "reconnecting"): void {
    this.#listeners.get(event)?.();
  }

  destroy(): void {
    this.calls.push("destroy");
  }

  connect(): Promise<never> {
    this.calls.push("connect");
    return Promise.reject(new Error("closed meanwhile"));
  }
}

/** A watch of a client that is up. */
function connected(): { readonly client: FakeClient; readonly watch: DeadSocketWatch } {
  const client = new FakeClient();
  const watch = new DeadSocketWatch(client);
  client.raise("connect");
  return { client, watch };
}

const REPLACED = ["destroy", "connect"];

describe("agbossjs/agboss#928: a dead socket is replaced", () => {
  it("nothing answered since the command was issued: destroyed and connected again, once for all its commands", () => {
    const { client, watch } = connected();
    const marks = [watch.issued(), watch.issued()];

    for (const mark of marks) watch.timedOut(mark);

    expect(client.calls).toEqual(REPLACED);
  });

  it("a command answered since then: the server is slow, not gone", () => {
    const { client, watch } = connected();
    const mark = watch.issued();
    watch.answered();

    watch.timedOut(mark);

    expect(client.calls).toEqual([]);
  });

  it("answers before the command was issued prove nothing", () => {
    const { client, watch } = connected();
    watch.answered();

    watch.timedOut(watch.issued());

    expect(client.calls).toEqual(REPLACED);
  });

  it("a command issued while the client connects says nothing of a socket, even when one is up by its timeout", () => {
    const client = new FakeClient();
    const watch = new DeadSocketWatch(client);
    watch.timedOut(watch.issued());
    client.raise("connect");
    client.raise("reconnecting");
    const waiting = watch.issued();
    watch.timedOut(waiting);
    client.raise("connect");
    watch.timedOut(waiting);

    expect(client.calls).toEqual([]);
  });

  it("a command of a connection that was replaced since says nothing of the new one; one of the new one does", () => {
    const { client, watch } = connected();
    const old = watch.issued();
    client.raise("reconnecting");
    client.raise("connect");

    watch.timedOut(old);
    expect(client.calls).toEqual([]);

    watch.timedOut(watch.issued());
    expect(client.calls).toEqual(REPLACED);
  });

  it("a client its owner is closing is left alone", () => {
    const { client, watch } = connected();
    client.isOpen = false;

    watch.timedOut(watch.issued());

    expect(client.calls).toEqual([]);
  });
});

describe("agbossjs/agboss#928: what the stores' client tells the watch", () => {
  /** The calls made on the client after one command that ends as `end`, beside another that times out. */
  async function callsBeside(end: () => Promise<string>): Promise<readonly string[]> {
    const { client, watch } = connected();
    let timeOut = (): void => undefined;
    const silent = new Promise<never>((_, reject) => {
      timeOut = () => {
        reject(new TimeoutReadError(100));
      };
    });
    const commands: Pick<RedisClient, "ping" | "get"> = {
      ping: () => silent,
      get: end,
    };
    const timed = timedClientOf(commands as RedisClient, 100, watch);
    const ping = timed.ping().catch(() => undefined);
    await timed.get("k").catch(() => undefined);
    timeOut();
    await ping;
    return client.calls;
  }

  it("a value and a refusal of the server are answers: a timeout beside them replaces nothing", async () => {
    expect(await callsBeside(() => Promise.resolve("v"))).toEqual([]);
    expect(await callsBeside(() => Promise.reject(new SimpleError("ERR boom")))).toEqual([]);
  });

  it("a lost socket is no answer: the timeout replaces the socket", async () => {
    expect(await callsBeside(() => Promise.reject(new Error("socket closed")))).toEqual(REPLACED);
  });

  it("a command that never got sent is a timeout too", async () => {
    expect(await callsBeside(() => Promise.reject(new TimeoutError("not sent")))).toEqual(REPLACED);
  });
});
