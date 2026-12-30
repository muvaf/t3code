import type { LimrunDeviceHostConfig } from "@t3tools/contracts/device";

export const newLimrunDeviceHost = (id: string): LimrunDeviceHostConfig => ({
  kind: "limrun",
  id,
  label: "Limrun",
  apiKey: "",
  region: "",
  maxConcurrentSessions: 2,
  maxSessionMinutes: 60,
  idleMinutes: 10,
});

/**
 * Adds, replaces, or removes one Limrun host. With `keepKey`, the environment keeps the key it
 * holds: a saved key arrives redacted, and one environment's key says nothing about another's.
 */
export function updateLimrunDeviceHosts(
  hosts: ReadonlyArray<LimrunDeviceHostConfig>,
  host: LimrunDeviceHostConfig,
  remove: boolean,
  keepKey = false,
): ReadonlyArray<LimrunDeviceHostConfig> {
  if (remove) return hosts.filter((candidate) => candidate.id !== host.id);
  const existing = hosts.find((candidate) => candidate.id === host.id);
  const next = keepKey ? { ...host, apiKey: existing?.apiKey ?? "" } : host;
  return existing
    ? hosts.map((candidate) => (candidate.id === host.id ? next : candidate))
    : [...hosts, next];
}
