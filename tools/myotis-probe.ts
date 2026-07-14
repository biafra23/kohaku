/**
 * myotis-probe — checks which JSON-RPC methods kohaku needs are served by a
 * local myotis endpoint (or any Ethereum JSON-RPC endpoint).
 *
 * Usage:
 *   pnpm exec tsx tools/myotis-probe.ts [--url http://localhost:8545]
 *   MYOTIS_RPC_URL=http://localhost:9545 pnpm exec tsx tools/myotis-probe.ts
 *
 * Phase 1 probes each required method with raw JSON-RPC requests and
 * classifies the result (OK / MISSING / ERROR). Phase 2 replays the same
 * endpoint through @kohaku-eth/provider's raw() backend, so responses must
 * also survive kohaku's own decoding. Phase 3 checks behaviors kohaku's
 * sync code depends on: batched eth_getLogs ranges and JSON-RPC batch
 * requests.
 *
 * Expects the endpoint to serve Sepolia (chainId 11155111); probe targets
 * are the contracts kohaku actually syncs (tornado-cash instance registry,
 * privacy-pools entrypoint, WETH).
 */

import { raw } from "../packages/provider/src/raw";

const SEPOLIA_CHAIN_ID = 11155111n;

// Sepolia contracts kohaku syncs (packages/tornado-cash/src/config.ts,
// packages/privacy-pools/src/config.ts)
const TORNADO_INSTANCE_REGISTRY = "0x4e69fD587118dFb64957d18654E3894118E9B1BF";
const TORNADO_REGISTRY_DEPLOY_BLOCK = 5594611n;
const PRIVACY_POOLS_ENTRYPOINT = "0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB";
const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const PROBE_SENDER = "0x000000000000000000000000000000000000dEaD";

type Status = "OK" | "MISSING" | "ERROR" | "SKIP";
type Row = { name: string; status: Status; detail: string };

class RpcError extends Error {
  constructor(public code: number | undefined, message: string) {
    super(message);
  }
}

const url =
  process.argv.includes("--url")
    ? process.argv[process.argv.indexOf("--url") + 1]
    : process.env.MYOTIS_RPC_URL ?? "http://localhost:8545";

let nextId = 1;

const rpc = async (method: string, params?: unknown[]): Promise<unknown> => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // kohaku's raw() passes CallData through verbatim, which may contain
    // bigints — serialize them as hex quantities like viem/ethers transports do
    body: JSON.stringify(
      { jsonrpc: "2.0", id: nextId++, method, params: params ?? [] },
      (_k, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v),
    ),
  });
  if (!res.ok) throw new RpcError(undefined, `HTTP ${res.status} ${res.statusText}`);
  const body = await res.json() as { result?: unknown; error?: { code: number; message: string } };
  if (body.error) throw new RpcError(body.error.code, body.error.message);
  return body.result;
};

const isMissing = (e: unknown): boolean =>
  e instanceof RpcError &&
  (e.code === -32601 ||
    /not (found|supported|implemented|available)|unknown method|does not exist/i.test(e.message));

const classify = (e: unknown): { status: Status; detail: string } =>
  isMissing(e)
    ? { status: "MISSING", detail: (e as Error).message }
    : { status: "ERROR", detail: e instanceof Error ? e.message : String(e) };

const hex = (n: bigint) => `0x${n.toString(16)}`;

const printTable = (title: string, rows: Row[]) => {
  const w = Math.max(...rows.map((r) => r.name.length), 4) + 2;
  console.log(`\n${title}`);
  console.log("-".repeat(w + 60));
  for (const r of rows) {
    const mark = { OK: "✓", MISSING: "✗", ERROR: "!", SKIP: "-" }[r.status];
    console.log(`${mark} ${r.name.padEnd(w)} ${r.status.padEnd(8)} ${r.detail.slice(0, 100)}`);
  }
};

const main = async () => {
  console.log(`Probing ${url} (expecting Sepolia, chainId ${SEPOLIA_CHAIN_ID})`);

  try {
    await rpc("eth_chainId");
  } catch (e) {
    // An RpcError (JSON-RPC or HTTP error) still proves the endpoint is
    // reachable; anything else means we couldn't connect at all.
    if (!(e instanceof RpcError)) {
      console.error(`\nEndpoint unreachable: ${e instanceof Error ? e.message : e}`);
      console.error("Is the myotis app running and listening on this URL?");
      process.exit(2);
    }
  }

  // ---- Phase 1: raw JSON-RPC, one probe per method kohaku requires ----
  const rows: Row[] = [];
  let latestBlock = 0n;
  let sampleTxHash: string | undefined;

  const probe = async (
    name: string,
    fn: () => Promise<string>, // returns detail on success
  ) => {
    try {
      rows.push({ name, status: "OK", detail: await fn() });
    } catch (e) {
      rows.push({ name, ...classify(e) });
    }
  };

  await probe("eth_chainId", async () => {
    const id = BigInt(await rpc("eth_chainId") as string);
    return id === SEPOLIA_CHAIN_ID ? `chainId ${id}` : `chainId ${id} — NOT Sepolia (${SEPOLIA_CHAIN_ID})!`;
  });

  await probe("eth_blockNumber", async () => {
    latestBlock = BigInt(await rpc("eth_blockNumber") as string);
    return `block ${latestBlock}`;
  });

  await probe("eth_getBlockByNumber", async () => {
    const block = await rpc("eth_getBlockByNumber", ["latest", true]) as
      { number: string; timestamp: string; transactions?: { hash: string }[] } | null;
    if (!block?.timestamp) throw new Error("no timestamp in block");
    sampleTxHash = block.transactions?.[0]?.hash;
    return `block ${BigInt(block.number)} @ ${new Date(Number(BigInt(block.timestamp)) * 1000).toISOString()}`;
  });

  await probe("eth_getBalance", async () => {
    const bal = BigInt(await rpc("eth_getBalance", [WETH, "latest"]) as string);
    return `WETH contract holds ${bal} wei`;
  });

  await probe("eth_getCode", async () => {
    const code = await rpc("eth_getCode", [TORNADO_INSTANCE_REGISTRY, "latest"]) as string;
    if (!code || code === "0x") throw new Error("empty code for tornado instance registry — wrong network?");
    return `${(code.length - 2) / 2} bytes at instance registry`;
  });

  await probe("eth_getTransactionCount", async () => {
    const nonce = BigInt(await rpc("eth_getTransactionCount", [PROBE_SENDER, "latest"]) as string);
    return `nonce ${nonce}`;
  });

  await probe("eth_getTransactionReceipt", async () => {
    if (!sampleTxHash) {
      // fall back to digging a tx out of recent privacy-pools/tornado logs
      const logs = await rpc("eth_getLogs", [{
        fromBlock: hex(latestBlock - 5000n), toBlock: "latest", address: PRIVACY_POOLS_ENTRYPOINT,
      }]) as { transactionHash?: string }[];
      sampleTxHash = logs[0]?.transactionHash;
    }
    if (!sampleTxHash) return "SKIP: no sample tx hash available";
    const receipt = await rpc("eth_getTransactionReceipt", [sampleTxHash]) as
      { blockNumber: string; logs: unknown[]; gasUsed: string } | null;
    if (!receipt) throw new Error(`null receipt for known tx ${sampleTxHash}`);
    return `receipt for ${sampleTxHash.slice(0, 18)}…: ${receipt.logs.length} logs, gasUsed ${BigInt(receipt.gasUsed)}`;
  });

  await probe("eth_getLogs", async () => {
    const logs = await rpc("eth_getLogs", [{
      fromBlock: hex(TORNADO_REGISTRY_DEPLOY_BLOCK),
      toBlock: hex(TORNADO_REGISTRY_DEPLOY_BLOCK + 10000n),
      address: TORNADO_INSTANCE_REGISTRY,
    }]) as unknown[];
    return `${logs.length} logs from instance registry (10k-block historical range)`;
  });

  await probe("eth_call", async () => {
    // WETH.symbol()
    const out = await rpc("eth_call", [{ to: WETH, data: "0x95d89b41" }, "latest"]) as string;
    if (!out || out === "0x") throw new Error("empty return from WETH.symbol()");
    return `WETH.symbol() returned ${out.length > 20 ? out.slice(0, 20) + "…" : out}`;
  });

  await probe("eth_estimateGas", async () => {
    const gas = BigInt(await rpc("eth_estimateGas", [{ from: PROBE_SENDER, to: WETH, value: "0x0" }]) as string);
    return `${gas} gas for simple transfer`;
  });

  await probe("eth_gasPrice", async () => {
    return `${BigInt(await rpc("eth_gasPrice") as string)} wei`;
  });

  printTable("Phase 1 — required JSON-RPC methods (raw)", rows);

  // ---- Phase 2: same endpoint through kohaku's raw() provider backend ----
  // Proves response shapes survive kohaku's own decoding (hex parsing,
  // log/receipt conversion), i.e. what host.provider would actually see.
  const provider = raw({ request: (({ method, params }: { method: string; params?: unknown[] }) =>
    rpc(method, params as unknown[])) } as never);

  const compat: Row[] = [];
  const compatProbe = async (name: string, fn: () => Promise<string>) => {
    try {
      compat.push({ name, status: "OK", detail: await fn() });
    } catch (e) {
      compat.push({ name, ...classify(e) });
    }
  };

  await compatProbe("getChainId", async () => `${await provider.getChainId()}`);
  await compatProbe("getBlockNumber", async () => `${await provider.getBlockNumber()}`);
  await compatProbe("getBalance", async () => `${await provider.getBalance(WETH as never)}`);
  await compatProbe("getCode", async () => `${((await provider.getCode(TORNADO_INSTANCE_REGISTRY as never)).length - 2) / 2} bytes`);
  await compatProbe("getTransactionCount", async () => `${await provider.getTransactionCount(PROBE_SENDER as never)}`);
  await compatProbe("getGasPrice", async () => `${await provider.getGasPrice()}`);
  await compatProbe("call", async () => `${await provider.call({ to: WETH, data: "0x95d89b41" } as never)}`.slice(0, 40));
  await compatProbe("estimateGas", async () => `${await provider.estimateGas({ from: PROBE_SENDER, to: WETH, value: 0n } as never)}`);
  await compatProbe("getLogs", async () => {
    const logs = await provider.getLogs({
      fromBlock: TORNADO_REGISTRY_DEPLOY_BLOCK,
      toBlock: TORNADO_REGISTRY_DEPLOY_BLOCK + 10000n,
      address: TORNADO_INSTANCE_REGISTRY as never,
    });
    return `${logs.length} logs decoded via kohaku TxLog converter`;
  });
  await compatProbe("getTransactionReceipt", async () => {
    if (!sampleTxHash) return "SKIP: no sample tx hash";
    const r = await provider.getTransactionReceipt(sampleTxHash);
    return r ? `status ${r.status}, ${r.logs.length} logs` : "null receipt";
  });

  printTable("Phase 2 — kohaku EthereumProvider compatibility (via raw())", compat);

  // ---- Phase 3: sync-behavior checks ----
  const behavior: Row[] = [];

  // kohaku's railgun RpcSyncer walks history in small consecutive eth_getLogs
  // batches (default 10 blocks); tornado/privacy-pools EthClient similar.
  try {
    const t0 = Date.now();
    let total = 0;
    for (let i = 0n; i < 3n; i++) {
      const from = TORNADO_REGISTRY_DEPLOY_BLOCK + i * 10n;
      const logs = await rpc("eth_getLogs", [{
        fromBlock: hex(from), toBlock: hex(from + 9n), address: TORNADO_INSTANCE_REGISTRY,
      }]) as unknown[];
      total += logs.length;
    }
    behavior.push({ name: "batched getLogs (3×10 blocks)", status: "OK", detail: `${total} logs in ${Date.now() - t0}ms` });
  } catch (e) {
    behavior.push({ name: "batched getLogs (3×10 blocks)", ...classify(e) });
  }

  // wide-range getLogs: detects server-side range caps that break cold sync
  try {
    const logs = await rpc("eth_getLogs", [{
      fromBlock: hex(TORNADO_REGISTRY_DEPLOY_BLOCK), toBlock: "latest", address: TORNADO_INSTANCE_REGISTRY,
    }]) as unknown[];
    behavior.push({ name: "wide-range getLogs (deploy→latest)", status: "OK", detail: `${logs.length} logs` });
  } catch (e) {
    behavior.push({ name: "wide-range getLogs (deploy→latest)", ...classify(e) });
  }

  // JSON-RPC batch request (array body) — optional, but some tooling uses it
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: nextId++, method: "eth_chainId", params: [] },
        { jsonrpc: "2.0", id: nextId++, method: "eth_blockNumber", params: [] },
      ]),
    });
    const body = await res.json();
    behavior.push(Array.isArray(body) && body.length === 2 && body.every((b) => b.result)
      ? { name: "JSON-RPC batch (array) request", status: "OK", detail: "both sub-requests answered" }
      : { name: "JSON-RPC batch (array) request", status: "ERROR", detail: `unexpected response: ${JSON.stringify(body).slice(0, 80)}` });
  } catch (e) {
    behavior.push({ name: "JSON-RPC batch (array) request", ...classify(e) });
  }

  printTable("Phase 3 — sync behavior (informational)", behavior);

  const missing = [...rows, ...compat].filter((r) => r.status === "MISSING");
  const errored = [...rows, ...compat].filter((r) => r.status === "ERROR");
  console.log(`\nSummary: ${missing.length} missing, ${errored.length} erroring, of ${rows.length} required methods.`);
  if (missing.length) console.log(`Missing: ${[...new Set(missing.map((r) => r.name))].join(", ")}`);
  process.exit(missing.length || errored.length ? 1 : 0);
};

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
