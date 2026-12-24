---
section: Fixed
issue: 928
---

**A dead Redis connection is replaced after a command timeout** (agbossjs/agboss#928): on a half-open connection (a NAT or a load balancer that dropped its state) node-redis keeps the socket, so every later command timed out too, until the operating system gave the socket up, often after a quarter of an hour. Now a command that times out while nothing at all was answered since it was issued closes the socket, and the client connects again; its other waiting commands reject, a write's outcome unknown. A server that is only slow keeps its connection.
