import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { LimrunDeviceHostConfig } from "@t3tools/contracts/device";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import { readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import { AGENT_DEVICE_VERSION } from "./DeviceToolchain.ts";
import * as LimrunDeviceHost from "./LimrunDeviceHost.ts";
import type { SimulatorClient } from "./LimrunIosSettings.ts";

/** A simulator that keeps preferences and prints them as `defaults` does. */
const fakeSimulator = () => {
  const domains = new Map<string, Map<string, string>>();
  const posted: string[] = [];
  const permissions: string[][] = [];
  const state = { offline: false };
  const runCommand = ([, , tool, ...args]: string[]) => {
    if (tool === "notifyutil") posted.push(...args.filter((arg) => arg !== "-p"));
    if (tool !== "defaults") return { code: 0, stdout: "", stderr: "" };
    const [verb, name, key, , value] = args;
    if (verb === "write") {
      domains.set(name!, (domains.get(name!) ?? new Map<string, string>()).set(key!, value!));
      return { code: 0, stdout: "", stderr: "" };
    }
    const values = domains.get(name!);
    if (!values) return { code: 1, stdout: "", stderr: `Domain ${name} does not exist` };
    const lines = [...values].map(
      ([k, v]) => `    ${/^\w+$/.test(k) && !k.startsWith("_") ? k : `"${k}"`} = ${v};`,
    );
    return { code: 0, stdout: `{\n${lines.join("\n")}\n}\n`, stderr: "" };
  };
  const client: SimulatorClient = {
    simctl: (args) => ({
      wait: async () => {
        if (state.offline) throw new Error("connection closed");
        return runCommand(args);
      },
    }),
    setVoiceOver: async (enabled) => {
      runCommand([
        "spawn",
        "booted",
        "defaults",
        "write",
        "com.apple.Accessibility",
        "VoiceOverTouchEnabled",
        "-int",
        enabled ? "1" : "0",
      ]);
    },
    setPermission: async (...args) => void permissions.push(args),
    disconnect: () => {},
  };
  return { client, posted, permissions, state };
};

const config = (overrides: Partial<LimrunDeviceHostConfig> = {}): LimrunDeviceHostConfig => ({
  kind: "limrun",
  id: "cloud",
  label: "Limrun",
  apiKey: "organization-key",
  maxConcurrentSessions: 1,
  maxSessionMinutes: 10,
  idleMinutes: 2,
  ...overrides,
});

interface CreateBody {
  readonly metadata: { readonly labels: Record<string, string> };
  readonly spec: Record<string, unknown>;
}

/** Limrun's API and the instances it runs, which only answer while they exist. */
const fakeLimrun = () => {
  const created: CreateBody[] = [];
  const instances = new Map<string, { labels: Record<string, string>; state: string }>();
  const released: string[] = [];
  const options = { readyState: "ready", failDelete: false, agentError: "" };
  const describeInstance = (id: string) => ({
    metadata: { id },
    status: {
      state: instances.get(id)!.state,
      token: `token-${id}`,
      apiUrl: `https://device.test/${id}`,
      adapters: { t3code: { url: `https://device.test/${id}/adapters/t3code` } },
      sidecar: {
        agentDevice: options.agentError
          ? { errorMessage: options.agentError }
          : { url: `https://device.test/${id}/agent-device` },
      },
    },
  });
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const reply = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      if (url.origin === "https://device.test") {
        const [, id, ...route] = url.pathname.split("/");
        if (!instances.has(id!)) return reply({}, 404);
        expect(request.headers.authorization).toBe(`Bearer token-${id}`);
        if (route.join("/") === "adapters/t3code/api")
          return reply(
            id!.startsWith("android_") ? { serial: "limrun" } : { device: `UDID-${id}` },
          );
        if (route.join("/") === "adapters/t3code/api/screenshot")
          return HttpClientResponse.fromWeb(request, new Response(Uint8Array.of(137, 80, 78, 71)));
        if (route[0] === "agent-device") {
          if (body?.params.command === "close") released.push(body.params.session);
          return reply({ result: { ok: true } });
        }
        return reply({}, 404);
      }
      expect(url.origin).toBe("https://api.limrun.com");
      expect(request.headers.authorization).toBe("Bearer organization-key");
      const [, , collection, id] = url.pathname.split("/");
      const platform = collection!.replace("_instances", "");
      if (request.method === "POST") {
        created.push(body);
        const next = `${platform}_${created.length}`;
        instances.set(next, { labels: body.metadata.labels, state: options.readyState });
        return reply(describeInstance(next), 201);
      }
      if (!id) {
        const [label, value] = url.searchParams.get("labelSelector")!.split("=");
        return reply(
          [...instances]
            .filter(
              ([key, instance]) =>
                key.startsWith(`${platform}_`) && instance.labels[label!] === value,
            )
            .map(([key]) => describeInstance(key)),
        );
      }
      if (!instances.has(id) || !id.startsWith(`${platform}_`))
        return reply({ message: "instance not found" }, 404);
      if (request.method === "DELETE") {
        if (options.failDelete) return reply({ message: "try again" }, 503);
        instances.delete(id);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }
      return reply(describeInstance(id));
    }),
  );
  return { http, created, instances, released, options };
};

const layer = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-limrun-host-" }),
  Layer.succeed(SecretResolver.SecretResolver, {
    label: (provider) => Effect.succeed(provider),
    read: () => Effect.succeed([]),
    invalidate: () => Effect.void,
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const makeHost = Effect.fn(function* (
  limrun: ReturnType<typeof fakeLimrun>,
  hostConfig = config(),
  clients: Partial<LimrunDeviceHost.LimrunClients> = {},
) {
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const host = yield* LimrunDeviceHost.make(hostConfig, {
    ios: () => Promise.reject(new Error("No simulator client")),
    android: () => Promise.reject(new Error("No emulator client")),
    ...clients,
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, limrun.http),
    Effect.provideService(Scope.Scope, scope),
    Effect.provideService(HostProcess.Environment, { LIMRUN_API_KEY: "wrong-inherited-key" }),
  );
  const ready = yield* host.ensureReady(() => Effect.void);
  const catalog = (yield* ready.devices.list).devices;
  return { host, ready, catalog, scope };
});

describe("Limrun host", () => {
  it.effect("starts a bounded simulator and routes its stream and agent to it", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      const { ready, catalog } = yield* makeHost(limrun, config());
      expect(catalog.map(({ name, version, booted }) => [name, version, booted])).toEqual([
        ["iPhone", "iOS", false],
        ["iPad", "iOS", false],
        ["iPhone Duo", "iOS", false],
        ...["Android phone", "Android foldable", "Android tablet"].flatMap((name) =>
          ["17", "16", "15", "14"].map((version) => [name, `Android ${version}`, false]),
        ),
      ]);

      const id = yield* ready.devices.boot(catalog[2]!);
      expect(limrun.created[0]!.spec).toEqual({
        model: "iphone-duo",
        hardTimeout: "10m",
        inactivityTimeout: "2m",
        sidecar: { agentDevice: { enabled: true, version: AGENT_DEVICE_VERSION } },
      });
      const listed = (yield* ready.devices.list).devices.find((device) => device.id === id);
      expect(listed).toMatchObject({ name: "iPhone Duo", booted: true });
      expect(yield* ready.devices.agentEndpoint!(id)).toEqual({
        baseUrl: `https://device.test/${id}/agent-device`,
        token: `token-${id}`,
        agentDeviceId: `UDID-${id}`,
      });
      expect(yield* ready.devices.screenshot!(listed!)).toEqual(Uint8Array.of(137, 80, 78, 71));

      const headers = { authorization: `Bearer token-${id}` };
      const stream = `https://device.test/${id}/adapters/t3code`;
      expect(
        yield* ready.upstream!(
          `/vendor/serve-sim/helper/${id}/webrtc/offer`,
          new URLSearchParams("hostId=cloud"),
        ),
      ).toEqual({
        url: `${stream}/helper/UDID-${id}/webrtc/offer?hostId=cloud`,
        headers,
        protocols: [],
      });
      expect(
        yield* ready.upstream!("/vendor/serve-sim/helper/ws", new URLSearchParams({ device: id })),
      ).toEqual({ url: `${stream}/helper/ws?device=UDID-${id}`, headers, protocols: [] });
      expect(
        yield* ready.upstream!("/vendor/serve-sim/api", new URLSearchParams("device=ios_other")),
      ).toBeNull();

      yield* ready.releaseAgentSession!("thread-1", id);
      expect(limrun.released).toEqual(["thread-1"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("starts an Android emulator and runs T3's adb commands on it", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      const shell: string[] = [];
      let connections = 0;
      const disconnected = Promise.withResolvers<void>();
      const { ready, catalog } = yield* makeHost(limrun, config(), {
        android: async (options) => {
          expect(options).toEqual({
            apiUrl: "https://device.test/android_1",
            token: "token-android_1",
          });
          connections++;
          return {
            adbShell: async (command, args = []) => {
              expect([command, args[0]]).toEqual(["sh", "-c"]);
              shell.push(args[1]!);
              return { stdout: "Night mode: yes", stderr: "", exitCode: 0, truncated: false };
            },
            disconnect: disconnected.resolve,
          };
        },
      });
      const id = yield* ready.devices.boot(
        catalog.find((device) => device.id === "limrun:android:foldable:14")!,
      );
      expect(id).toBe("android_1");
      expect(limrun.created[0]!.spec).toMatchObject({
        model: "foldable",
        clues: [{ kind: "OSVersion", osVersion: "14" }],
      });
      expect((yield* ready.devices.agentEndpoint!(id)).agentDeviceId).toBe("limrun");
      expect(
        yield* ready.upstream!("/vendor/serve-emu/ws", new URLSearchParams({ device: id })),
      ).toMatchObject({
        url: `https://device.test/${id}/adapters/t3code/ws?device=limrun`,
      });
      expect(
        yield* ready.upstream!("/vendor/serve-sim/api", new URLSearchParams({ device: id })),
      ).toBeNull();

      yield* runDeviceAction(ready, "android", {
        hostId: "cloud",
        deviceId: id,
        type: "openUrl",
        url: "https://example.com/?a=1&b=it's",
      });
      expect(shell).toEqual([
        "am start -a android.intent.action.VIEW -d 'https://example.com/?a=1&b=it'\\''s'",
      ]);
      yield* runDeviceAction(ready, "android", {
        hostId: "cloud",
        deviceId: id,
        type: "setLocation",
        latitude: 48.8584,
        longitude: 2.2945,
      });
      expect(shell.at(-1)).toContain("set-test-provider-location gps --location 48.8584,2.2945");
      yield* runDeviceAction(ready, "android", {
        hostId: "cloud",
        deviceId: id,
        type: "launchApp",
        appId: "com.example.app",
      });
      expect(shell.at(-1)).toBe(
        "monkey --pct-syskeys 0 -p com.example.app -c android.intent.category.LAUNCHER 1",
      );
      expect((yield* readDeviceDetail(ready, "android", id)).settings.appearance).toBe("dark");

      yield* runDeviceAction(ready, "android", {
        hostId: "cloud",
        deviceId: id,
        type: "setOrientation",
        value: "landscape_left",
      });
      expect(shell.at(-1)).toBe("cmd window user-rotation lock 1");
      expect(connections).toBe(1);
      yield* ready.devices.shutdown({ id, platform: "android" });
      yield* Effect.promise(() => disconnected.promise);
      expect(limrun.instances.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps the limit until a simulator is really deleted", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      const { ready, catalog } = yield* makeHost(limrun);
      const id = yield* ready.devices.boot(catalog[0]!);
      limrun.options.failDelete = true;
      expect(Exit.isFailure(yield* Effect.exit(ready.devices.shutdown(catalog[0]!)))).toBe(false);
      expect(
        Exit.isFailure(yield* Effect.exit(ready.devices.shutdown({ id, platform: "ios" }))),
      ).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(ready.devices.boot(catalog[0]!)))).toBe(true);
      expect(limrun.created).toHaveLength(1);

      limrun.options.failDelete = false;
      yield* ready.devices.shutdown({ id, platform: "ios" });
      expect(limrun.instances.size).toBe(0);
      expect(yield* ready.devices.boot(catalog[0]!)).toBe("ios_2");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("counts an instance whose startup and cleanup both failed against the limit", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      limrun.options.readyState = "creating";
      limrun.options.failDelete = true;
      const { ready, catalog } = yield* makeHost(limrun, config({ maxConcurrentSessions: 1 }));
      const boot = yield* Effect.forkChild(Effect.exit(ready.devices.boot(catalog[0]!)));
      yield* TestClock.adjust("6 minutes");
      expect(Exit.isFailure(yield* Fiber.join(boot))).toBe(true);
      expect(limrun.instances.size).toBe(1);

      limrun.options.readyState = "ready";
      yield* Effect.exit(ready.devices.boot(catalog[0]!));
      expect(limrun.created).toHaveLength(1);

      limrun.options.failDelete = false;
      yield* ready.devices.list;
      expect(limrun.instances.size).toBe(0);
      expect(yield* ready.devices.boot(catalog[0]!)).toBe("ios_2");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses to start a device when a refreshed key is unavailable", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      const apiKey = {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/Limrun/key",
      };
      let key: string | undefined = "organization-key";
      const resolver: SecretResolver.SecretResolver["Service"] = {
        label: (provider) => Effect.succeed(provider),
        read: () => Effect.sync(() => [key]),
        invalidate: () => Effect.sync(() => void (key = undefined)),
      };
      const { ready, catalog } = yield* makeHost(limrun, config({ apiKey })).pipe(
        Effect.provideService(SecretResolver.SecretResolver, resolver),
      );
      const id = yield* ready.devices.boot(catalog[0]!);
      yield* resolver.invalidate([apiKey]);
      yield* ready.devices.shutdown({ id, platform: "ios" });
      expect(limrun.instances.size).toBe(0);
      const result = yield* Effect.exit(ready.devices.boot(catalog[0]!));
      expect(limrun.created).toHaveLength(1);
      expect(Exit.isFailure(result)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("deletes a simulator that never becomes ready", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      limrun.options.readyState = "creating";
      const { ready, catalog } = yield* makeHost(limrun);
      const boot = yield* Effect.forkChild(Effect.exit(ready.devices.boot(catalog[0]!)));
      yield* TestClock.adjust("6 minutes");
      expect(Exit.isFailure(yield* Fiber.join(boot))).toBe(true);
      expect(limrun.created).toHaveLength(1);
      expect(limrun.instances.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("deletes what an earlier server left running, and nobody else's", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      const first = yield* makeHost(limrun);
      yield* first.ready.devices.boot(first.catalog[0]!);
      limrun.instances.set("ios_other", {
        labels: { "t3code-host": "another-server" },
        state: "ready",
      });
      yield* makeHost(limrun);
      expect([...limrun.instances.keys()]).toEqual(["ios_other"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("deletes running simulators when the host stops", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      const { ready, catalog, scope } = yield* makeHost(limrun);
      yield* ready.devices.boot(catalog[0]!);
      expect(limrun.instances.size).toBe(1);
      yield* Scope.close(scope, Exit.void);
      expect(limrun.instances.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("drops a simulator that ended on Limrun's side", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      const { ready, catalog } = yield* makeHost(limrun);
      const id = yield* ready.devices.boot(catalog[0]!);
      limrun.instances.delete(id);
      yield* TestClock.adjust("20 seconds");
      expect((yield* ready.devices.list).devices.some((device) => device.id === id)).toBe(false);
      expect(Exit.isFailure(yield* Effect.exit(ready.devices.agentEndpoint!(id)))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("streams a simulator whose agent-device failed and reports why", () =>
    Effect.gen(function* () {
      const limrun = fakeLimrun();
      limrun.options.agentError = "agent-device could not start";
      const { ready, catalog } = yield* makeHost(limrun);
      const id = yield* ready.devices.boot(catalog[0]!);
      expect(
        yield* ready.upstream!("/vendor/serve-sim/api", new URLSearchParams({ device: id })),
      ).not.toBeNull();
      const error = yield* Effect.flip(ready.devices.agentEndpoint!(id));
      expect(error.message).toContain("agent-device could not start");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("routes simulator commands and push payloads to the booted device", () =>
    Effect.gen(function* () {
      const commands: Array<{ args: string[]; stdin?: string }> = [];
      const { ready, catalog } = yield* makeHost(fakeLimrun(), config(), {
        ios: async () => ({
          ...fakeSimulator().client,
          simctl: (args, options) => ({
            wait: async () => {
              commands.push({ args, ...(options?.stdin ? { stdin: String(options.stdin) } : {}) });
              return { code: 0, stdout: "", stderr: "" };
            },
          }),
        }),
      });
      const target = { hostId: "cloud", deviceId: yield* ready.devices.boot(catalog[0]!) };
      yield* runDeviceAction(ready, "ios", { ...target, type: "setAppearance", value: "dark" });
      yield* runDeviceAction(ready, "ios", {
        ...target,
        type: "sendPush",
        appId: "com.example.app",
        payload: "hello",
      });
      expect(commands).toEqual([
        { args: ["ui", "booted", "appearance", "dark"] },
        { args: ["push", "booted", "com.example.app", "-"], stdin: '{"aps":{"alert":"hello"}}' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("changes and reads back the settings simctl has no command for", () =>
    Effect.gen(function* () {
      const simulator = fakeSimulator();
      const { ready, catalog } = yield* makeHost(fakeLimrun(), config(), {
        ios: async () => simulator.client,
      });
      const deviceId = yield* ready.devices.boot(catalog[0]!);
      const target = { hostId: "cloud", deviceId } as const;
      const settings = readDeviceDetail(ready, "ios", deviceId).pipe(
        Effect.map((detail) => detail.settings),
      );
      const off = {
        reduceMotion: false,
        reduceTransparency: false,
        showBorders: false,
        voiceOver: false,
        liquidGlass: "clear",
        colorFilter: "none",
      };
      expect(yield* settings).toMatchObject(off);

      for (const setting of [
        "reduceMotion",
        "reduceTransparency",
        "showBorders",
        "voiceOver",
      ] as const) {
        yield* runDeviceAction(ready, "ios", {
          ...target,
          type: "setToggle",
          setting,
          value: true,
        });
        expect(yield* settings).toMatchObject({ ...off, [setting]: true });
        yield* runDeviceAction(ready, "ios", {
          ...target,
          type: "setToggle",
          setting,
          value: false,
        });
        expect(yield* settings).toMatchObject(off);
      }
      yield* runDeviceAction(ready, "ios", { ...target, type: "setLiquidGlass", value: "tinted" });
      expect(yield* settings).toMatchObject({ ...off, liquidGlass: "tinted" });
      yield* runDeviceAction(ready, "ios", { ...target, type: "setLiquidGlass", value: "clear" });
      for (const value of ["grayscale", "red-green", "green-red", "blue-yellow", "none"] as const) {
        yield* runDeviceAction(ready, "ios", { ...target, type: "setColorFilter", value });
        expect(yield* settings).toMatchObject({ ...off, colorFilter: value });
      }
      expect(new Set(simulator.posted)).toEqual(
        new Set([
          "com.apple.accessibility.cache.reduce.motion",
          "com.apple.accessibility.cache.enhance.background.contrast",
          "com.apple.accessibility.cache.button.shapes.enabled",
          "UIViewGlassLegibilityUpdateNotification",
          "com.apple.mediaaccessibility.displayFilterSettingsChanged",
          "com.apple.accessibility.cache.grayscale",
        ]),
      );

      yield* runDeviceAction(ready, "ios", {
        ...target,
        type: "setPermission",
        appId: "com.example.app",
        permission: "notifications",
        decision: "revoke",
      });
      expect(simulator.permissions).toEqual([["com.example.app", "notifications", "denied"]]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("reports settings it could not read as unknown, not off", () =>
    Effect.gen(function* () {
      const simulator = fakeSimulator();
      const { ready, catalog } = yield* makeHost(fakeLimrun(), config(), {
        ios: async () => simulator.client,
      });
      const deviceId = yield* ready.devices.boot(catalog[0]!);
      simulator.state.offline = true;
      expect((yield* readDeviceDetail(ready, "ios", deviceId)).settings).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
