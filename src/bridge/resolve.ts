// Find the bridge a client should use: the socket env var while its
// socket exists, else discovery. Shared by the CLI and the script API
// (code-api/script.ts) so both reach the same server the same way.

import { bridgeAddressGone, discoverBridgeAddress, type DiscoveryOpts } from "./discovery.js";

export interface ResolveBridgeOpts {
  // The env var naming the socket; also the discovery namespace.
  socketEnvVar: string;
  // false turns discovery off; otherwise overrides for tests.
  discovery?: false | Omit<DiscoveryOpts, "namespace">;
  env?: NodeJS.ProcessEnv;
}

export interface BridgeTarget {
  address?: string;
  // How the address was found: the env var, or discovery.
  via?: "env" | "session" | "cwd";
  // Set when the env var names a socket that is gone and discovery
  // found nothing.
  stale?: string;
  // Set when the env var's socket was gone and discovery replaced it.
  replaced?: string;
}

// A gone socket usually means the server restarted, so discovery gets a
// chance to find the replacement before giving up.
export async function resolveBridgeTarget(opts: ResolveBridgeOpts): Promise<BridgeTarget> {
  const env = opts.env ?? process.env;
  const discover = () =>
    opts.discovery === false
      ? Promise.resolve(undefined)
      : discoverBridgeAddress({ env, ...opts.discovery, namespace: opts.socketEnvVar });

  const explicit = env[opts.socketEnvVar];
  if (explicit) {
    if (!bridgeAddressGone(explicit)) return { address: explicit, via: "env" };
    const found = await discover();
    return found ? { address: found.address, via: found.via, replaced: explicit } : { stale: explicit };
  }
  const found = await discover();
  return found ? { address: found.address, via: found.via } : {};
}
