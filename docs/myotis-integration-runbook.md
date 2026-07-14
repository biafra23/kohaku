# Myotis ⇄ Kohaku integration runbook (macOS)

A self-contained runbook for setting up kohaku on macOS and using a locally
running **myotis** desktop app as kohaku's data access layer (JSON-RPC on
localhost, network: **Sepolia**), to find out which JSON-RPC methods myotis is
still missing. Written to be executed by a local Claude Code session (or
followed manually) on a Mac that has both repos checked out:

- this kohaku fork (`biafra23/kohaku`)
- the myotis origin (`biafra23/myotis`)

All kohaku-side research below is already done — do not re-derive it.

---

## Background: how kohaku consumes an RPC data layer

Kohaku is a **libraries monorepo** (there is no wallet app in this repo). Its
data access goes through one abstraction:

- `packages/provider/src/provider.ts` defines the `EthereumProvider<T>`
  interface that every package consumes.
- `packages/provider/src/raw/index.ts` — `raw(client)` — implements the whole
  interface via literal JSON-RPC calls over anything exposing
  `.request({ method, params })`. The existing light-client backends are just
  thin wrappers around it (`src/helios/index.ts`, `src/colibri/index.ts`).
  **A myotis backend follows the identical pattern** — eventually as
  `packages/provider/src/myotis/index.ts`, but for this phase no new code is
  needed: point any existing backend at myotis's localhost URL.
- Single injection point: `Host.provider`
  (`packages/plugins/src/host/index.ts`). All protocol packages
  (tornado-cash, privacy-pools) and the Rust/WASM railgun syncer
  (via `crates/railgun-ts/sdk/ethereum-provider.ts` ⇄
  `crates/eip-1193-provider/src/js.rs`) do RPC through it. The localhost
  pattern already exists in tests:
  `packages/privacy-pools/tests/utils/mock-host.ts` builds
  `viem(createPublicClient({ transport: http('http://127.0.0.1:8545') }))`.

### The JSON-RPC surface kohaku requires from the node

| # | Method | Used by / notes |
|---|--------|-----------------|
| 1 | `eth_chainId` | provider, tornado-cash, privacy-pools |
| 2 | `eth_blockNumber` | provider, all sync code |
| 3 | `eth_getBlockByNumber` | tornado-cash, privacy-pools (block timestamps) |
| 4 | `eth_getBalance` | provider |
| 5 | `eth_getCode` | provider; tornado-cash binary-searches deployment blocks with it |
| 6 | `eth_getTransactionCount` | provider, tornado-cash (account nonce) |
| 7 | `eth_getTransactionReceipt` | provider (`waitForTransaction` polls it every 100 ms) |
| 8 | `eth_getLogs` | **heaviest** — event sync in tornado-cash, privacy-pools, railgun; batched consecutive block-range queries (railgun `RpcSyncer` defaults to 10-block batches) plus wide historical ranges on cold sync |
| 9 | `eth_call` | contract reads everywhere (`EthClient.makeContractRequest`) |
| 10 | `eth_estimateGas` | provider |
| 11 | `eth_gasPrice` | provider, tornado-cash |

Explicitly **not** needed from myotis:

- `eth_sendRawTransaction` — never used. Transactions leave via **ERC-4337
  bundlers** (`eth_sendUserOperation`, `eth_estimateUserOperationGas`,
  `eth_getUserOperationReceipt`, `pimlico_getUserOperationGasPrice`) at a
  separate bundler URL (e.g. Pimlico), independent of the data layer.
- `anvil_*` / `evm_*` / `eth_getStorageAt` — test-suite only.
- Railgun cold sync can alternatively use Subsquid GraphQL
  (`crates/railgun/src/indexer/syncer/subsquid.rs`), reducing `eth_getLogs`
  pressure.

Behavioral requirements beyond method names: hex-quantity block tags **and**
`latest` must both be accepted; `eth_getBlockByNumber` must return
`timestamp`; receipts/logs must carry `blockNumber`, `topics`, `data`,
`address`, `gasUsed`, `status`; `eth_getLogs` must handle address+topics
filters over historical ranges (Sepolia contracts kohaku syncs go back to
block ~5.6M).

---

## Phase 1 — macOS toolchain (Homebrew, no nix)

Mirrors CI (`.github/actions/setup-workspace/action.yml`), which proves the
non-nix path. Versions matter for the wasm toolchain.

```sh
# Node 24 + pnpm 11 (repo .nvmrc says 22; CI uses 24 — either works, prefer 24)
brew install node@24 pnpm just binaryen

# Rust 1.93.0 + wasm target (rustup, not brew rust)
brew install rustup
rustup toolchain install 1.93.0
rustup default 1.93.0
rustup target add wasm32-unknown-unknown
rustup component add rust-src llvm-tools
rustup toolchain install nightly   # only for `cargo fmt` (rustfmt.toml uses unstable features)

# wasm-pack + wasm-bindgen-cli (exact version required by crates/railgun-ts)
cargo install wasm-pack
cargo install wasm-bindgen-cli --version 0.2.108

# Foundry (anvil/forge) — for tests and as a full-RPC reference endpoint
curl -L https://foundry.paradigm.xyz | bash && foundryup
```

Checks: `node -v` (≥22), `pnpm -v` (≥10), `rustc -V` (1.93.0),
`wasm-bindgen -V` (0.2.108), `wasm-opt --version` (≥129 — CI installs
binaryen 129 because wasm-pack's bundled one is too old; brew's is fine),
`anvil -V`.

## Phase 2 — build kohaku & sanity-test

From the kohaku repo root:

```sh
pnpm install
pnpm build          # includes wasm-pack build of crates/railgun-ts
pnpm --filter @kohaku-eth/provider test
pnpm --filter @kohaku-eth/privacy-pools test:unit
```

No env vars are needed to build or run unit tests. Known state (verified on
master `08febc2`):

- provider tests: 38/38 pass; privacy-pools unit: 38/38 pass.
- `@kohaku-eth/tornado-cash test:unit` has **10 pre-existing failures**
  (tests reference `dataService.isPoolRootValid` etc. that no longer exist —
  upstream test drift, not an environment problem). Don't chase these.
- e2e tests additionally need `.env` values from `.env.sample`
  (`RPC_URL_SEPOLIA`, `DEV_*`); fill manually — sops/secrets access is
  maintainer-only and not required.

## Phase 3 — static gap analysis of myotis

In the myotis repo, find the JSON-RPC server implementation (the request
router / method dispatch table) and record:

1. Which of the 11 required methods are implemented / partial / absent.
2. Behavioral notes per method: supported block tags (`latest` vs hex vs
   both), `eth_getLogs` filter support (address, topics, range caps),
   `eth_getBlockByNumber` field completeness (esp. `timestamp`,
   `transactions`), receipt/log field completeness (see list above).
3. Server details: port, bind address, CORS headers (the Chrome extension
   will call it from an extension origin — missing CORS will break Phase 6),
   JSON-RPC batch (array) support (optional, informational).
4. Which network(s) myotis can serve, and how it sources data — this decides
   whether historical `eth_getLogs` back to block ~5.6M is even satisfiable.
5. Myotis's stack (language, framework, how the desktop app is packaged) —
   needed for the Phase 7 bundling recommendation.

Record everything in the gap matrix (template in Phase 7).

## Phase 4 — empirical probe against the running myotis app

`tools/myotis-probe.ts` (in this repo, next to this runbook) probes all 11
methods with raw JSON-RPC, then replays them through kohaku's actual `raw()`
provider backend (so myotis's response *shapes* must survive kohaku's own
decoders), then checks sync behaviors (batched + wide-range `eth_getLogs`,
JSON-RPC batch requests). Probe targets are the real Sepolia contracts kohaku
syncs (tornado instance registry `0x4e69…B1BF` from block 5594611,
privacy-pools entrypoint `0x34A2…21cB`, WETH).

```sh
# sanity-check the probe itself against a full node first
anvil --fork-url <a-sepolia-rpc-url> --port 8545 &   # or any Sepolia RPC
pnpm exec tsx tools/myotis-probe.ts --url http://localhost:8545

# then the real thing: start the myotis desktop app, note its RPC port
pnpm exec tsx tools/myotis-probe.ts --url http://localhost:<myotis-port>
```

Exit code 0 = all 11 methods work through kohaku's decoders; 1 = gaps found
(printed as MISSING/ERROR rows — MISSING means the method isn't implemented,
ERROR means it exists but failed on kohaku-shaped inputs, which is still a
gap). Paste the output tables into the gap matrix as the empirical column.

## Phase 5 — real flow test (event sync through myotis)

The likely pain point is `eth_getLogs` under sustained batched sync. Exercise
it with a real protocol flow, using the test-host pattern from
`packages/privacy-pools/tests/utils/mock-host.ts`: construct a `Host` whose
`provider` is `viem(createPublicClient({ chain: sepolia, transport:
http('http://localhost:<myotis-port>') }))`, instantiate the tornado-cash or
privacy-pools plugin against it, and run a sync (privacy-pools
`DataService`/tornado `EthClient` cold-start from the deployment blocks in
`packages/*/src/config.ts`). Watch the myotis logs for rejected/failed
requests and note range limits or timeouts.

Alternative (heavier, optional): point the existing e2e suites at myotis by
setting `RPC_URL_SEPOLIA=http://localhost:<myotis-port>` — note anvil *forks*
that URL, which additionally demands `eth_getStorageAt`-class methods that
kohaku itself never needs; treat failures there as anvil requirements, not
kohaku requirements.

## Phase 6 — Kohaku wallet extension against myotis

The wallet Chrome extension is **not in this monorepo** — locate its checkout
on this Mac (or clone it) first. Then:

1. Find where its Sepolia network RPC URL is configured (network settings UI
   /"custom RPC", or the provider-construction site in code — it consumes
   this monorepo's packages, so look for where it builds the `Host` /
   `EthereumProvider` and substitute the myotis URL there).
2. Build and load it unpacked: `chrome://extensions` → Developer mode →
   *Load unpacked* → the extension's build output dir.
3. Exercise wallet flows on Sepolia: account balance, activity/history
   (drives `eth_getLogs` sync), shielded-pool views, and a send attempt
   (should hit the bundler, not myotis — confirms the tx path is unaffected).
4. Capture every failing call: myotis's request log + the extension service
   worker's DevTools network/console. CORS failures show up here, not in the
   probe (the probe runs from Node, no origin checks).

## Phase 7 — deliverables

### Gap matrix (fill from Phases 3, 4, 5, 6)

| Method | Static (code) | Probe | Sync test | Extension | Notes / work item |
|---|---|---|---|---|---|
| eth_chainId | | | – | | |
| eth_blockNumber | | | | | |
| eth_getBlockByNumber | | | | | timestamp field? |
| eth_getBalance | | | – | | |
| eth_getCode | | | | | hex block tags? |
| eth_getTransactionCount | | | – | | |
| eth_getTransactionReceipt | | | | | field completeness |
| eth_getLogs | | | | | range caps, topics filters |
| eth_call | | | | | |
| eth_estimateGas | | | – | | |
| eth_gasPrice | | | | | |
| CORS for extension origin | – | – | – | | |
| historical data depth | | – | | | back to ~block 5.6M |

### Step-2 outline: bundling myotis with kohaku

Decide once myotis's stack is known (Phase 3.5). Options, in rough order of
preference:

1. **In-process provider backend** — if myotis's core can compile to
   WASM/npm: new `packages/provider/src/myotis/index.ts` following the
   helios/colibri pattern (`raw(client)` around a myotis client object), plus
   a subpath export in `packages/provider/package.json`. Cleanest for the
   extension (no separate process, no CORS).
2. **Sidecar process** — the embedding app spawns/bundles the myotis binary
   and connects to its localhost port; kohaku side is just a `raw()`/`viem()`
   provider pointed at it. Fine for desktop, awkward for a pure extension
   (extensions can't spawn processes — would require a native messaging host
   or the user running the app).
3. **npm-distributed service** — myotis ships as an npm package with a
   programmatic start API; apps embed it in their own runtime.

Write the recommendation, with the completed gap matrix and prioritized
myotis work items, into `docs/myotis-integration.md` (or an issue on the
myotis repo).

---

## Appendix — what was already verified in a Linux container (2026-07-14)

- `pnpm install` and the full TS build (`pnpm -r --filter '!kohaku'
  --filter '!@kohaku-eth/railgun' build`) pass on master `08febc2`.
- `crates/railgun-ts` (wasm) was **not** buildable there (the container's
  proxy blocks GitHub-hosted toolchain downloads and the Cargo git patches in
  the workspace `Cargo.toml`); expected to work on an unrestricted Mac.
- Unit-test status as listed in Phase 2 (incl. the 10 pre-existing
  tornado-cash failures).
- `tools/myotis-probe.ts` was validated against a mock partial-RPC server:
  correctly reports MISSING for absent methods (exit 1) and all-OK (exit 0)
  against a complete one. It was not run against a real Sepolia node there —
  do the anvil sanity check in Phase 4 first.
