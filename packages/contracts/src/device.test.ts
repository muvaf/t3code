import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  DeviceServiceState,
  EasDeviceHostConfig,
  LimrunDeviceHostConfig,
  LimrunDeviceHostConfigs,
  SimlockDeviceHostConfig,
} from "./device.ts";
import { secretSettingsFields } from "./settings.ts";
const encodeState = Schema.encodeSync(DeviceServiceState);
const decodeState = Schema.decodeUnknownSync(DeviceServiceState);
// The host summary as clients decoded it before Expo hosts existed.
const decodeOlderState = Schema.decodeUnknownSync(
  Schema.Struct({
    hosts: Schema.Array(
      Schema.Struct({ id: Schema.String, kind: Schema.Literals(["local", "ssh"]) }),
    ),
  }),
);

describe("configured device hosts", () => {
  it("bounds Limrun lifetime and concurrent devices and rejects duplicate host IDs", () => {
    const decode = Schema.decodeUnknownSync(LimrunDeviceHostConfigs);
    const host = { kind: "limrun", id: "cloud", label: "Cloud" };
    expect(decode([host])[0]).toMatchObject({
      maxSessionMinutes: 60,
      maxConcurrentSessions: 2,
      apiKey: "",
    });
    expect(() => decode([{ ...host, maxSessionMinutes: 0 }])).toThrow();
    expect(() => decode([{ ...host, maxConcurrentSessions: 21 }])).toThrow();
    expect(() => decode([host, host])).toThrow();
  });

  it("marks the Expo access token as a secret setting", () => {
    expect(secretSettingsFields(EasDeviceHostConfig)).toEqual(["accessToken"]);
    expect(secretSettingsFields(SimlockDeviceHostConfig)).toEqual(["agentToken"]);
    expect(secretSettingsFields(LimrunDeviceHostConfig)).toEqual(["apiKey"]);
  });
});

describe("device state for clients from before Expo hosts", () => {
  const summary = {
    label: "Host",
    platforms: [],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const state = {
    hosts: [
      { ...summary, id: "local", kind: "local" as const },
      { ...summary, id: "eas", kind: "eas" as const },
      { ...summary, id: "pool", kind: "simlock" as const },
      { ...summary, id: "limrun", kind: "limrun" as const },
    ],
    hostStatus: "ready" as const,
    hostStatuses: {},
    devices: [],
    sessions: [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };

  it("sends Expo and Simlock hosts where an older client does not look, and reads them back", () => {
    const wire = encodeState(state);
    expect(decodeOlderState(wire).hosts.map((host) => host.id)).toEqual(["local"]);
    expect(decodeState(wire).hosts).toEqual(state.hosts);
  });
});
