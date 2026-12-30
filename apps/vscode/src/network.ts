import { Agent, fetch as request } from "undici";
import * as vscode from "vscode";

export const NETWORK_SETTING = "devToolkit.network.verifyCertificates";

export function verifyCertificates(): boolean {
  return vscode.workspace.getConfiguration("devToolkit.network").get("verifyCertificates", false);
}

const agents = new Map<boolean, Agent>();

/** Isolated dispatchers keep this setting out of other extensions and global TLS state. */
export const gatewayFetch: typeof fetch = async (input, init) => {
  const verify = verifyCertificates();
  let dispatcher = agents.get(verify);
  if (!dispatcher) {
    dispatcher = new Agent({ connect: { rejectUnauthorized: verify } });
    agents.set(verify, dispatcher);
  }
  return (await request(String(input), {
    ...init,
    dispatcher,
  } as Parameters<typeof request>[1])) as unknown as Response;
};

export function disposeNetwork(): void {
  for (const agent of agents.values()) void agent.destroy();
  agents.clear();
}
