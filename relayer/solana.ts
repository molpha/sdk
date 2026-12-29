/** Reads the registry on Solana at `finalized`, which is what the sync sources report. */
import { address, type Address } from "@solana/kit";
import { base64ToBytes } from "../src/core/encoding.js";
import {
  decodeProviderKeyAccount,
  decodeRegistryAccount,
  type ProviderKeyView,
  type RegistryView,
} from "../src/solana/accounts.js";
import { addressBytes } from "../src/solana/kit.js";
import {
  providerKeyPda,
  registryPda,
  registryStatePda,
} from "../src/solana/pdas.js";
import { providerLogEntries, providerLogRoots, sameBytes } from "./registry.js";

/** The most accounts one `getMultipleAccounts` returns. */
const PAGE = 100;

export interface SolanaState {
  head: RegistryView;
  keys: ProviderKeyView[];
  entries: Uint8Array[];
  /** The provider log root after 0, 1, ... entries; the last one is Solana's. */
  logRoots: Uint8Array[];
}

export class SolanaReader {
  readonly program: Address;
  readonly registryState: Address;
  /** Versions never change, but a program that was wiped and set up again has other ones. */
  private readonly snapshots = new Map<number, RegistryView>();

  constructor(
    private readonly rpcUrl: string,
    programId: string,
  ) {
    this.program = address(programId);
    this.registryState = registryStatePda(this.program);
  }

  private async accounts(
    addresses: Address[],
  ): Promise<Array<Uint8Array | null>> {
    let response: Response;
    try {
      response = await fetch(this.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getMultipleAccounts",
          params: [addresses, { encoding: "base64", commitment: "finalized" }],
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      // The cause can hold the URL, and that an API key.
      throw new Error("the Solana RPC did not answer");
    }
    if (!response.ok) {
      throw new Error(`the Solana RPC answered HTTP ${response.status}`);
    }
    const { result, error } = (await response.json()) as {
      result?: { value: Array<{ owner: string; data: [string] } | null> };
      error?: { code: number };
    };
    if (!result) throw new Error(`Solana RPC error ${error?.code}`);
    return result.value.map((account, i) => {
      if (account === null) return null;
      if (account.owner !== this.program) {
        throw new Error(`${addresses[i]} does not belong to the program`);
      }
      return base64ToBytes(account.data[0]);
    });
  }

  /** One registry version. */
  async registry(version: number): Promise<RegistryView> {
    const known = this.snapshots.get(version);
    if (known) return known;
    const [data] = await this.accounts([registryPda(version, this.program)]);
    if (!data) throw new Error(`registry ${version} does not exist`);
    const registry = decodeRegistryAccount(data);
    this.snapshots.set(version, registry);
    return registry;
  }

  /** The newest version and the whole provider log. Read again when they change in between. */
  async read(): Promise<SolanaState> {
    this.snapshots.clear();
    for (let attempt = 0; attempt < 5; attempt++) {
      const state = await this.state();
      const head = await this.registry(state.version);
      const keys: ProviderKeyView[] = [];
      for (;;) {
        const page = await this.accounts(
          Array.from({ length: PAGE }, (_, i) =>
            providerKeyPda(keys.length + i + 1, this.program),
          ),
        );
        const end = page.indexOf(null);
        const found = end < 0 ? page : page.slice(0, end);
        keys.push(...found.map((data) => decodeProviderKeyAccount(data!)));
        if (end >= 0) break;
      }
      const after = await this.state();
      if (
        after.version !== state.version ||
        !sameBytes(after.logRoot, state.logRoot)
      ) {
        continue;
      }
      if (!sameBytes(head.root, state.root)) {
        throw new Error("the Registry account does not match RegistryState");
      }
      const entries = providerLogEntries(keys);
      const logRoots = providerLogRoots(addressBytes(this.program), entries);
      if (!sameBytes(logRoots.at(-1)!, state.logRoot)) {
        throw new Error("the provider keys do not match RegistryState");
      }
      return { head, keys, entries, logRoots };
    }
    throw new Error("the registry kept changing");
  }

  private async state() {
    const [data] = await this.accounts([this.registryState]);
    if (!data) throw new Error("the program has no RegistryState");
    const view = new DataView(data.buffer, data.byteOffset);
    return {
      version: view.getUint32(8, true),
      root: data.slice(12, 44),
      logRoot: data.slice(44, 76),
    };
  }
}
