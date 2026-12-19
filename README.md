# Rainbase

**Rainbase is an autonomous adversarial formal-verification system for investigating software repositories.**

It helps engineering teams determine whether a system actually behaves as intended, especially under concurrency, failures, retries, and recovery.

A team points Rainbase at a codebase. Rainbase investigates its behaviour, derives explicit specifications, challenges those specifications through a team of agents, and uses formal verification and executable tests to examine whether the expected properties hold. It then produces reproducible evidence showing what was verified, what failed, and what remains uncertain.

The product addresses a gap between **what engineers believe their systems guarantee and what the implementation can actually demonstrate**.

## Running the host

The host is the single long-running Rainbase process. It owns the data directory, which holds the mission ledger, the two Omega stores and the artifact directory, and it refuses to start while another host holds the same directory. Clients talk to it only through its control boundary: JSON requests over HTTP on a Unix socket in the data directory, authenticated with a bearer token.

```bash
export RAINBASE_HOST_TOKEN=...          # bearer token for the control boundary
export RAINBASE_OPERATOR_ID=operator-1  # the human identity that token acts as
npm run dev                             # RAINBASE_DATA_DIR defaults to ./data
```

The host recovers every mission it finds on start-up, then runs the scheduler continuously: it promotes tasks whose dependencies are committed, starts attempts on free workers, commits verified output and finalizes missions whose required work and report are committed.

## Command line

`npm run cli -- <command>` is a thin client of the control boundary. It validates each request against the protocol before sending it, prints the host's response as JSON, and exits with 1 when the host refuses a request and 2 on a usage or validation error.

```bash
npm run cli -- create mission.json
npm run cli -- start m-overnight
npm run cli -- status m-overnight
npm run cli -- propose-revision m-overnight proposal.json
npm run cli -- approvals m-overnight
npm run cli -- approve m-overnight req-rev-2 app-rev-2
npm run cli -- revise m-overnight revision.json
```

Run it without arguments for the full command list. `RAINBASE_SOCKET` overrides the default socket path `./data/rainbase.sock`.

## License

Apache License 2.0. See `LICENSE`.
