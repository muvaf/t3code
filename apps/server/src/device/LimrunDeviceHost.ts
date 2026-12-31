/**
 * Limrun instances serve serve-sim's or serve-emu's protocol and agent-device themselves, so T3 only
 * starts, routes to and stops them. Each one bills until it stops: this host bounds them, stops them
 * all when it stops, and stops the ones a previous server left behind.
 */
import {
  DeviceBootError,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DeviceHostSummary,
  type LimrunDeviceHostConfig,
} from "@t3tools/contracts/device";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { AGENT_DEVICE_VERSION } from "./DeviceToolchain.ts";
import { type LimrunApi, type LimrunInstance, makeLimrunApi } from "./LimrunApi.ts";

const HUB_PREFIXES = { ios: "/vendor/serve-sim", android: "/vendor/serve-emu" } as const;
const OWNER_LABEL = "t3code-host";
const POLL_INTERVAL = Duration.seconds(1);
const START_TIMEOUT = Duration.minutes(5);
const PREVIEW_TIMEOUT = Duration.seconds(20);
// How stale a running instance's state may get before listing rechecks it.
const STATUS_TTL_MS = 15_000;

const ANDROID_VERSIONS = ["17", "16", "15", "14"];

function catalogEntry(
  platform: "ios" | "android",
  model: string,
  name: string,
  androidVersion?: string,
) {
  return {
    model,
    androidVersion,
    device: {
      id: `limrun:${platform}:${model}${androidVersion ? `:${androidVersion}` : ""}`,
      platform,
      name,
      version: androidVersion ? `Android ${androidVersion}` : "iOS",
      booted: false,
      physical: false,
    } satisfies DeviceHost.HostDevice,
  };
}

const CATALOG = [
  ...(
    [
      ["iphone", "iPhone"],
      ["ipad", "iPad"],
      ["iphone-duo", "iPhone Duo"],
    ] as const
  ).map(([model, name]) => catalogEntry("ios", model, name)),
  ...(
    [
      ["phone", "Android phone"],
      ["foldable", "Android foldable"],
      ["tablet", "Android tablet"],
    ] as const
  ).flatMap(([model, name]) =>
    ANDROID_VERSIONS.map((version) => catalogEntry("android", model, name, version)),
  ),
];

const decodeServeSimApi = HttpClientResponse.schemaBodyJson(
  Schema.Struct({ device: Schema.NonEmptyString }),
);
const decodeServeEmuApi = HttpClientResponse.schemaBodyJson(
  Schema.Struct({ serial: Schema.NonEmptyString }),
);

interface Running {
  readonly id: string;
  readonly device: DeviceHost.HostDevice;
  /** The device's own udid or serial, which its stream and agent-device know it by. */
  readonly remoteId: string;
  readonly streamUrl: string;
  readonly token: Redacted.Redacted<string>;
  readonly agentUrl: string | undefined;
  readonly agentError: string | undefined;
  checkedAt: number;
}

export const make = Effect.fn("LimrunDeviceHost.make")(function* (config: LimrunDeviceHostConfig) {
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const secrets = yield* SecretResolver.SecretResolver;
  const nodePath = yield* HostProcess.ExecutablePath;
  const directory = path.join(server.stateDir, "device", "limrun", config.id);
  const running = new Map<string, Running>();
  const initializeLock = yield* Semaphore.make(1);
  let starting = 0;
  // Bumped by every stop, so a start that finishes after one deletes its instance.
  let epoch = 0;
  let ownerId: string | undefined;
  let lastApi: LimrunApi | undefined;
  // A failed boot may still be billing even though there is no stream to list.
  const pendingDeletes = new Set<string>();
  let ready: DeviceHost.DeviceHostReady | null = null;

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError({
      hostId: config.id,
      hostLabel: config.label,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });
  const failed = (operation: string) => (cause: unknown) =>
    new DeviceOperationError({ operation, reason: "request_failed", cause });

  // Re-resolve references on each start so Settings → Refresh secrets takes effect.
  const resolveApi = Effect.gen(function* () {
    const key = config.apiKey
      ? yield* requireSettingsSecret(secrets, config.apiKey).pipe(
          Effect.mapError((error) => unavailable(error.message, error)),
        )
      : environment.LIMRUN_API_KEY;
    if (!key)
      return yield* unavailable(
        "Add a Limrun API key in Settings or set LIMRUN_API_KEY on the T3 server.",
      );
    lastApi = makeLimrunApi(http, key, environment.LIMRUN_BASE_URL);
    return lastApi;
  });
  // An unavailable secret must not prevent shutdown of an existing device.
  const existingApi = resolveApi.pipe(
    Effect.catch((error) => (lastApi ? Effect.succeed(lastApi) : Effect.fail(error))),
  );

  const connect = Effect.gen(function* () {
    const api = yield* resolveApi;
    if (ownerId) return { api, owner: ownerId };
    const file = path.join(directory, "owner");
    const owner = yield* Effect.gen(function* () {
      yield* ensureDeviceDirectory(server.stateDir, directory);
      const saved = yield* fs.readFileString(file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      );
      if (saved.trim()) return saved.trim();
      const created = `${yield* Random.nextIntBetween(0, 0x7fffffff)}-${yield* Random.nextIntBetween(0, 0x7fffffff)}`;
      yield* fs.writeFileString(file, created, { mode: 0o600 });
      return created;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => unavailable("Could not save this T3 server's identity.", cause)),
    );
    yield* Effect.forEach(
      ["ios", "android"] as const,
      (platform) =>
        api.list(platform, `${OWNER_LABEL}=${owner}`).pipe(
          Effect.flatMap((left) =>
            Effect.forEach(left, (instance) => api.remove(instance.metadata.id), {
              discard: true,
            }),
          ),
        ),
      { discard: true, concurrency: 2 },
    ).pipe(Effect.mapError((error) => unavailable(error.message, error)));
    ownerId = owner;
    return { api, owner };
  }).pipe(initializeLock.withPermit);

  const forget = (id: string) =>
    Effect.sync(() => {
      running.delete(id);
      pendingDeletes.delete(id);
    });

  const remove = (id: string) =>
    existingApi.pipe(
      Effect.flatMap((api) => api.remove(id)),
      Effect.andThen(forget(id)),
    );

  const cleanup = (id: string) =>
    remove(id).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not delete a Limrun instance", { id, cause }),
      ),
    );

  const authorized = (item: Pick<Running, "streamUrl" | "token">, route: string) =>
    http
      .execute(
        HttpClientRequest.get(`${item.streamUrl}${route}`).pipe(
          HttpClientRequest.bearerToken(Redacted.value(item.token)),
        ),
      )
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));

  const awaitReady = Effect.fn("LimrunDeviceHost.awaitReady")(function* (
    api: LimrunApi,
    created: LimrunInstance,
  ) {
    let instance = created;
    while (instance.status.state !== "ready") {
      if (instance.status.state === "terminated")
        return yield* unavailable(
          instance.status.errorMessage ?? "The device ended before it was ready.",
        );
      yield* Effect.sleep(POLL_INTERVAL);
      instance = yield* api
        .get(created.metadata.id)
        .pipe(Effect.mapError((error) => unavailable(error.message, error)));
    }
    return instance.status;
  });

  const start = Effect.fn("LimrunDeviceHost.start")(function* (
    entry: (typeof CATALOG)[number],
    startedIn: number,
  ) {
    const { api, owner } = yield* connect;
    if (epoch !== startedIn)
      return yield* unavailable(`${config.label} was stopped while the device started.`);
    const { platform } = entry.device;
    // Once Limrun made the instance it is always either tracked or deleted.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const created = yield* api
          .create(platform, {
            metadata: { displayName: "T3 Code", labels: { [OWNER_LABEL]: owner } },
            spec: {
              model: entry.model,
              ...(entry.androidVersion
                ? { clues: [{ kind: "OSVersion", osVersion: entry.androidVersion }] }
                : {}),
              hardTimeout: `${config.maxSessionMinutes}m`,
              inactivityTimeout: `${config.idleMinutes}m`,
              sidecar: { agentDevice: { enabled: true, version: AGENT_DEVICE_VERSION } },
            },
          })
          .pipe(Effect.mapError((error) => unavailable(error.message, error)));
        const id = created.metadata.id;
        return yield* restore(
          Effect.gen(function* () {
            const status = yield* awaitReady(api, created);
            const streamUrl = status.adapters?.t3code?.url;
            if (!status.token || !streamUrl)
              return yield* unavailable(
                `Limrun did not return a connection to the device. Check that the API key may control ${platform === "ios" ? "iOS simulators" : "Android emulators"}.`,
              );
            const token = Redacted.make(status.token);
            const remoteId = yield* authorized({ streamUrl, token }, "/api").pipe(
              Effect.flatMap((response) =>
                platform === "ios"
                  ? decodeServeSimApi(response).pipe(Effect.map((api) => api.device))
                  : decodeServeEmuApi(response).pipe(Effect.map((api) => api.serial)),
              ),
              Effect.scoped,
              Effect.timeout(PREVIEW_TIMEOUT),
              Effect.mapError((cause) => unavailable("The device's stream did not answer.", cause)),
            );
            if (epoch !== startedIn)
              return yield* unavailable(`${config.label} was stopped while the device started.`);
            running.set(id, {
              id,
              device: { ...entry.device, id, booted: true },
              remoteId,
              streamUrl,
              token,
              agentUrl: status.sidecar?.agentDevice?.url,
              agentError: status.sidecar?.agentDevice?.errorMessage,
              checkedAt: yield* Clock.currentTimeMillis,
            });
            return id;
          }).pipe(
            Effect.timeoutOrElse({
              duration: START_TIMEOUT,
              orElse: () => Effect.fail(unavailable("The device did not start in time.")),
            }),
          ),
        ).pipe(
          Effect.onError(() => {
            pendingDeletes.add(id);
            return cleanup(id);
          }),
        );
      }),
    );
  });

  const dropEnded = Effect.gen(function* () {
    yield* Effect.forEach([...pendingDeletes], cleanup, { discard: true, concurrency: 4 });
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      [...running.values()].filter((item) => now - item.checkedAt > STATUS_TTL_MS),
      (item) =>
        existingApi.pipe(
          Effect.flatMap((api) => api.get(item.id)),
          Effect.flatMap((instance) =>
            instance.status.state === "terminated"
              ? forget(item.id)
              : Effect.sync(() => void (item.checkedAt = now)),
          ),
          Effect.catchIf(
            (error) => error._tag === "LimrunRequestError" && error.status === 404,
            () => forget(item.id),
          ),
          // One failed request does not take a live device off the list.
          Effect.ignore,
        ),
      { discard: true, concurrency: 4 },
    );
  });

  const devices: DeviceHost.DeviceOperations = {
    list: dropEnded.pipe(
      Effect.andThen(
        Effect.sync(() => ({
          devices: [
            ...CATALOG.map(({ device }) => device),
            ...[...running.values()].map(({ device }) => device),
          ],
          detail: undefined,
        })),
      ),
    ),
    boot: (device) =>
      Effect.suspend((): Effect.Effect<string, DeviceBootError | DeviceHostUnavailableError> => {
        if (running.has(device.id)) return Effect.succeed(device.id);
        const entry = CATALOG.find((candidate) => candidate.device.id === device.id);
        if (!entry) {
          const reason = "This Limrun device has ended. Open a new one from the list.";
          return Effect.fail(
            new DeviceBootError({
              hostId: config.id,
              deviceId: device.id,
              reason: "launch_failed",
              diagnostics: reason,
              cause: new Error(reason),
            }),
          );
        }
        if (running.size + pendingDeletes.size + starting >= config.maxConcurrentSessions)
          return Effect.fail(
            unavailable(
              `${config.label} is limited to ${config.maxConcurrentSessions} running ${config.maxConcurrentSessions === 1 ? "device" : "devices"}. Close one in the Device panel first.`,
            ),
          );
        starting++;
        return start(entry, epoch).pipe(Effect.ensuring(Effect.sync(() => void starting--)));
      }),
    attach: (device) =>
      running.has(device.id)
        ? Effect.void
        : Effect.fail(failed("attach")(new Error("The device has ended"))),
    shutdown: (device) =>
      Effect.suspend(() => {
        const item = running.get(device.id);
        return item ? remove(item.id).pipe(Effect.mapError(failed("shutdown"))) : Effect.void;
      }),
    screenshot: (device) =>
      Effect.suspend(() => {
        const item = running.get(device.id);
        if (!item) return Effect.fail(failed("screenshot")(new Error("The device has ended")));
        return authorized(item, "/api/screenshot").pipe(
          Effect.flatMap((response) => response.arrayBuffer),
          Effect.map((buffer) => new Uint8Array(buffer)),
          Effect.scoped,
          Effect.timeout(PREVIEW_TIMEOUT),
          Effect.mapError(failed("screenshot")),
        );
      }),
    agentEndpoint: (deviceId) =>
      Effect.suspend(() => {
        const item = running.get(deviceId);
        if (!item) return Effect.fail(unavailable("This Limrun device is no longer running."));
        if (!item.agentUrl || item.agentError)
          return Effect.fail(
            unavailable(item.agentError ?? "agent-device is not running on this device."),
          );
        return Effect.succeed({
          baseUrl: item.agentUrl,
          token: Redacted.value(item.token),
          agentDeviceId: item.remoteId,
        });
      }),
    endsDevices: true,
  };

  /** Clients name a device by its instance; the instance knows it by the device's own id. */
  const upstream: NonNullable<DeviceHost.DeviceHostReady["upstream"]> = (hubPath, search) =>
    Effect.sync(() => {
      const helper = /^\/vendor\/serve-sim\/helper\/([^/]+)(\/.*)$/.exec(hubPath);
      const item = running.get(helper?.[1] ?? search.get("device") ?? "");
      if (!item) return null;
      const prefix = HUB_PREFIXES[item.device.platform];
      if (!hubPath.startsWith(`${prefix}/`)) return null;
      const route = helper ? `/helper/${item.remoteId}${helper[2]}` : hubPath.slice(prefix.length);
      const params = new URLSearchParams(search);
      if (params.has("device")) params.set("device", item.remoteId);
      return {
        url: `${item.streamUrl}${route}${params.size > 0 ? `?${params}` : ""}`,
        headers: { authorization: `Bearer ${Redacted.value(item.token)}` },
        protocols: [],
      };
    });

  const stop = Effect.suspend(() => {
    epoch++;
    return Effect.forEach([...running.keys(), ...pendingDeletes], cleanup, {
      discard: true,
      concurrency: 4,
    });
  });
  yield* Effect.addFinalizer(() => stop);

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = Effect.fn(
    "LimrunDeviceHost.ensureReady",
  )(function* (onPhase) {
    if (ready) return ready;
    yield* onPhase("starting", "Connecting to Limrun");
    yield* connect.pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({ hostId: config.id, step: "preparing Limrun", cause }),
      ),
    );
    ready = {
      nodePath,
      hub: { origin: environment.LIMRUN_BASE_URL ?? "https://api.limrun.com" },
      devices,
      upstream,
      run: () =>
        Effect.succeed({
          stdout: "",
          stderr: "Limrun devices cannot run host commands.",
          code: 127,
        }),
      releaseAgentSession: (session, deviceId) =>
        Effect.suspend(() => {
          const item = running.get(deviceId);
          return item?.agentUrl
            ? releaseAgentDeviceSession(http, {
                baseUrl: item.agentUrl,
                token: Redacted.value(item.token),
              })(session)
            : Effect.void;
        }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    return ready;
  });

  return DeviceHost.DeviceHost.of({
    id: config.id,
    label: config.label,
    summary: Effect.sync((): DeviceHostSummary => ({
      id: config.id,
      kind: "limrun",
      label: config.label,
      platforms: [
        { platform: "ios", available: true },
        { platform: "android", available: true },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    })),
    platformAvailability: Effect.fn("LimrunDeviceHost.platformAvailability")((platform) =>
      Effect.succeed({ platform, available: true }),
    ),
    ensureReady,
    ensureAgentReady: Effect.fn("LimrunDeviceHost.ensureAgentReady")((onPhase) =>
      ensureReady(onPhase).pipe(Effect.map((value) => ({ ...value, agentDevice: null }))),
    ),
    current: Effect.sync(() => ready),
    stopAgent: Effect.void,
    stop,
  });
});
