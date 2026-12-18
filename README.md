# Rainbase

**Rainbase is an autonomous adversarial formal-verification system for investigating software repositories.**

It helps engineering teams determine whether a system actually behaves as intended, especially under concurrency, failures, retries, and recovery.

A team points Rainbase at a codebase. Rainbase investigates its behaviour, derives explicit specifications, challenges those specifications through a team of agents, and uses formal verification and executable tests to examine whether the expected properties hold. It then produces reproducible evidence showing what was verified, what failed, and what remains uncertain.

The product addresses a gap between **what engineers believe their systems guarantee and what the implementation can actually demonstrate**.

Its primary users are platform engineers, SREs, and developers responsible for complex stateful or distributed systems.

Rainbase is not simply a static code analyser, an AI code reviewer, or a wrapper around a formal verification tool. Its defining proposition is an **ongoing, adversarial verification process that investigates a system and builds an auditable body of evidence about its correctness and reliability**.
## Night Shift submission

For the Night Shift challenge, Rainbase runs one recurring chore overnight: SonarQube technical-debt triage and bounded remediation.

1. Omega agents read the target repository's SonarQube Cloud issues, quality-gate state and the relevant source.
2. The crew deduplicates, classifies, prioritises and investigates actionable issues.
3. Rainbase checks each proposed change's scope, source snapshot, permitted paths, acceptance conditions and budget.
4. Each authorised change goes to Tirion with the exact base commit, permitted paths, intended change and acceptance checks.
5. Tirion produces a candidate commit in an isolated workspace. Rainbase captures that exact commit and runs the tests and SonarQube analysis against it.
6. A candidate becomes eligible for human review only after its required checks pass. Nothing is merged before SonarQube passes it; merge authority stays with a person.
7. The crew works through the queue and produces a morning report of completed work, failed attempts, unresolved issues, candidate changes and items that need attention.

Formal modelling and model checking are applied to an issue only when its risk justifies them.

| Agent (Omega) | Responsibility |
|---|---|
| Triage and investigation | Reads SonarQube issues and source context; produces an evidence-backed classification and priority |
| Remediation planner | Turns one eligible issue into a bounded change proposal |
| Independent reviewer | Challenges triage results and proposals against the evidence; cannot approve its own work |

Tirion is the coding worker, invoked without push credentials. Rainbase itself schedules work, enforces policy, accepts results and creates commits and pull requests.

## Status

Rainbase is at the bootstrap stage. The toolchain, CI with SonarQube Cloud analysis, and the SQLite version check used at startup exist. The service host, mission ledger, agent crew, tool gateway, SonarQube and GitHub clients, Tirion worker, recovery and morning report are not built yet.

## Requirements and commands

Node.js 26.15.0 (`.nvmrc`) and npm. Rainbase requires SQLite 3.51.3 or later, and both Rainbase and Omega use the SQLite bundled with Node; Node 26.15.0 bundles 3.54.1.

```sh
npm ci
npm run typecheck
npm run lint
npm run build
npm test
npm run test:coverage
```

## AI coding tools

Tirion is the primary coding tool used to build Rainbase. Claude Code (Anthropic) was also used, for the bootstrap toolchain configuration, the SQLite and Omega spike, and documentation.

## License

Apache License 2.0. See `LICENSE`.
