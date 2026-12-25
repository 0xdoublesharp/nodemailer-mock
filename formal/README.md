# Formal verification

Use `pnpm run formal:conformance` to check the built library against its models.
For example, a send can renew its OAuth2 token, disconnect, and retry through
the pool. The check compares the order of those events, the available capacity,
and the number of recorded messages with the TLA+ model.

## Run the checks

Start with the [development setup](../CONTRIBUTING.md#set-up). For Lean, install
[Elan](https://github.com/leanprover/elan) and make `lake` available on your
`PATH`. The [toolchain file](lean/lean-toolchain) selects the Lean version.
For TLA+, install Java and download
[`tla2tools.jar`](https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar).
Set `TLA2TOOLS_JAR` to the full path of the downloaded file.

Run the commands from the repository root. You can set `JAVA_HOME` to select
a JDK, `LAKE` to select the Lake executable, and `NODEMAILER_MOCK_TEMP` to
choose a writable directory for temporary files. Lake builds a temporary copy
of the proof sources. TLC uses a separate directory for each run. You can
set `TLC_METADIR` to choose where TLC stores its state during a check.

| Command | What it checks |
| --- | --- |
| `pnpm run formal:lean` | Build the Lean proofs with warnings treated as errors. |
| `pnpm run formal:tla` | Explore all reachable states in the four configurations below with TLC. |
| `pnpm run formal:conformance` | Build the library and proofs, compare Lean predictions with runtime results, and replay delivery events in TLC. |
| `pnpm run formal` | Run conformance and all four TLC configurations. |

Lean proves statements about the functions defined in the models. TLC explores
the configured bounds. The comparisons exercise real TypeScript behavior on
selected inputs and schedules. They don't establish that every execution of
the library matches a model.

## Compare Lean predictions with the library

[Conformance.lean](lean/Conformance.lean) generates inputs and expected results
from the same definitions used in the proofs. The [test driver](../test/formal/lean.mjs)
reads those cases directly and runs them against the compiled library. For
example, it holds a send in a plugin, resets the mock, and checks which fields
come from the reserved result, the saved defaults, or the rendered message.
It distinguishes a missing property from one explicitly set to `undefined`.

| Lean module | What the proofs establish | What the comparison exercises |
| --- | --- | --- |
| [SendResults](lean/Formal/SendResults.lean) | Queued and stale sends preserve a new one-time failure. The first eligible check consumes it once. Required and optional fields follow their respective override rules. | [Failure hooks and resets](../src/nodemailer-mock.ts), error identity, and [field precedence](../src/lib/response.ts) in both response modes. |
| [OAuthCache](lean/Formal/OAuthCache.lean) | Hits require matching credentials and an unexpired token. A rejected renewal cannot evict a later replacement with identical contents. | [Token provisioning](../src/lib/oauth2.ts) under retries, reset, and out-of-order completions with different providers or client IDs. |
| [AccessPolicy](lean/Formal/AccessPolicy.lean) | Combining [access restrictions](../src/lib/access-policy.ts) preserves each restriction. Changing a fixture URL refreshes its bytes. | [JSON attachment preparation](../src/lib/attachments.ts) when a plugin edits or replaces a descriptor, changes the URL, or renames the file. |
| [PoolLimits](lean/Formal/PoolLimits.lean) | Dispatch and completion preserve capacity. Timer delays stay in range. A reset invalidates pending notifications, and a busy transition invalidates a pending idle event. | [Pool microtasks](../src/lib/pool.ts) delivered after another send, close, or reset. |
| [TestMessageUrl](lean/Formal/TestMessageUrl.lean) | The bracket scan stays in bounds. The encoded message ID forms one nonempty path segment and excludes dot segments. | [Preview URLs](../src/lib/test-account.ts) for text and buffer responses, including Unicode, delimiters, trailing slashes, and malformed endings. |

The models treat credential identities and attachment objects as distinct
values. They use classified references for access checks and Unicode scalar
strings for URL encoding. The tests supply the JavaScript objects and streams.
If a comparison fails, the driver reports the group and input. Reproduce it
with the public API before changing the expected behavior. For example, a
`fields` failure identifies the response mode, whether the send crossed a
reset, and which saved and queued values the test supplied. A `notifications`
failure lists the operations that ran before the pool delivered its events.

## Explore TLA+ schedules

[MockPool](tla/MockPool.tla) checks FIFO dispatch, retries at the back of
the queue, rate limits, and shutdown. It includes errors whose metadata
getters throw, close the pool, or reset it.
[SendLifecycle](tla/SendLifecycle.tla) checks reservation order, token
replacement, and isolation across resets. Each successful send in the current
generation must appear exactly once in the history.

| Configuration | Bounds and behavior |
| --- | --- |
| [MockPool](tla/MockPool.cfg) | Two jobs, two slots, one retry per job, and at most one reset. |
| [MockPoolSingle](tla/MockPoolSingle.cfg) | Three jobs, one slot, one retry per job, and no reset. Two jobs can wait behind a retrying job. |
| [MockPoolUnlimited](tla/MockPoolUnlimited.cfg) | Two jobs, one slot, unlimited retries, and at most one reset. Repeated disconnects form a cycle because the retry count never affects a decision. |
| [SendLifecycle](tla/SendLifecycle.cfg) | Two sends, two outcomes per generation, one credential identity, and at most one reset. Each delivery attempt can renew its token once. |

All three pool configurations allow two dispatches per rate window and retire
a slot after two successes. With unlimited retries, a persistently disconnected
job can run indefinitely while the pool stays open. TLC checks that pending
jobs settle after close or reset. Progress assumes that callbacks return and
continuously enabled delivery steps and timers eventually run.

### Replay observed deliveries

The [trace test](../test/formal/traces.mjs) records dispatches, token requests,
delivery results, and pool events. At each step it also records `isIdle()` and
the length of `getSentMail()`. [DeliveryTrace](tla/DeliveryTrace.tla) combines
the pool and send models and checks the sequence from start to finish.

- The first attempt receives `EAUTH`, renews its token, and disconnects before
  sending. The next attempt receives another `EAUTH`, renews again, and
  succeeds. The history must contain one message. A separate send checks that
  the next queued outcome is still available.
- With unlimited retries, a reset after six disconnects must stop the retry
  loop. This replay checks a finite sequence. The unlimited configuration
  above checks cancellation across the retry cycle.

The test also changes a recorded renewal to an initial token request. TLC must
reject this trace by reporting a `TraceMatches` violation. A setup error or a
failed model build cannot satisfy this check.

## Run complementary tests

These checks run without Lean or TLC. The package check also needs registry
access to install the selected Nodemailer version.

- `pnpm run test:properties` runs 100 generated examples per property. It
  varies failure settings, plugin completion order, resets, and attachments.
  Set `FC_SEED` and `FC_NUM_RUNS` to replay a run with the same dependencies.
  The defaults are `20261214` and `100`. On failure, fast-check shrinks the
  input and prints the counterexample.
- `pnpm run test:mutation` runs selected regression tests on an unchanged
  copy, then introduces one defect at a time in that copy. Each defect must
  trigger an assertion in its designated test. A missing test, an ambiguous
  edit, or a process failure fails the check.
- `pnpm run test:package` installs the packed library in a fresh consumer.
  It compares MIME bytes, JSON, message IDs, envelopes, and refused addresses
  with Nodemailer's offline transports. Pass an exact version to check a specific peer, for
  example `pnpm run test:package 6.10.1`.

[CI](../.github/workflows/ci.yml) runs properties on Node.js 22 and 24 and
compares the packaged library with supported Nodemailer majors.
[Formal verification](../.github/workflows/verification.yml) runs conformance
on pull requests that change the checked code, models, tests, or tooling.
Weekly and manual runs also check all four TLC configurations, run the
mutation tests, and generate 1,000 examples per property.
