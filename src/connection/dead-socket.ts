import type { NodeRedisClient } from "./redis-client.js";

/** What of a node-redis client the watch needs: its connects, its state, and the way to replace its socket. */
export type ReplaceableClient = Pick<NodeRedisClient, "isOpen" | "destroy" | "connect"> & {
  on(event: "connect" | "reconnecting", listener: () => void): unknown;
};

/** The state of the connection when a command was issued. */
export interface CommandMark {
  /** Which connection was up then (0: none, the client was connecting). */
  readonly connection: number;
  /** How many commands had been answered. */
  readonly answered: number;
}

/**
 * Replaces the socket of a connection that died without a word (agbossjs/agboss#928): on a half-open one (a NAT or a load
 * balancer that dropped its state) every command times out until the operating system gives the socket up, often a quarter of
 * an hour, and node-redis keeps it. Its own `socketTimeout` is no help: a write counts as activity, so a client that keeps
 * sending never reaches it.
 *
 * A command that timed out proves the socket dead when nothing at all was answered since it was issued and the connection of
 * that moment is still the one: Redis answers in order, so a server that is only slow has answered a command before it. The
 * client is then destroyed — the commands waiting reject, a write's outcome unknown (`outcome.ts`) — and connected again, by
 * its own reconnect strategy for as long as it takes. A client its owner is closing is left alone, and so is one that is
 * down: it is reconnecting already.
 */
export class DeadSocketWatch {
  /** How many connections there were. */
  #connections = 0;
  /** The connection that is up, 0 while there is none. */
  #up = 0;
  #answered = 0;

  constructor(private readonly client: ReplaceableClient) {
    client.on("connect", () => {
      this.#connections += 1;
      this.#up = this.#connections;
    });
    client.on("reconnecting", () => {
      this.#up = 0;
    });
  }

  /** The mark of a command issued now. */
  issued(): CommandMark {
    return { connection: this.#up, answered: this.#answered };
  }

  /** The server answered a command, with a value or with an error of its own. */
  answered(): void {
    this.#answered += 1;
  }

  /** A command issued at `mark` timed out: the socket is replaced when it is dead. */
  timedOut(mark: CommandMark): void {
    const wasUp = mark.connection !== 0 && mark.connection === this.#up;
    if (!wasUp || mark.answered !== this.#answered || !this.client.isOpen) return;
    // the other commands of the dead socket time out on no connection: one replacement is enough
    this.#up = 0;
    this.client.destroy();
    // rejects only when the owner closes the client meanwhile: nothing to do then
    this.client.connect().catch(() => undefined);
  }
}
