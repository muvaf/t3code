import type { DevicePlatform } from "@t3tools/contracts/device";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const DEFAULT_BASE_URL = "https://api.limrun.com";
const REQUEST_TIMEOUT = Duration.seconds(30);

const Instance = Schema.Struct({
  metadata: Schema.Struct({ id: Schema.NonEmptyString }),
  status: Schema.Struct({
    state: Schema.String,
    token: Schema.optional(Schema.String),
    apiUrl: Schema.optional(Schema.String),
    errorMessage: Schema.optional(Schema.String),
    adapters: Schema.optional(
      Schema.Struct({ t3code: Schema.optional(Schema.Struct({ url: Schema.String })) }),
    ),
    sidecar: Schema.optional(
      Schema.Struct({
        agentDevice: Schema.optional(
          Schema.Struct({
            url: Schema.optional(Schema.String),
            errorMessage: Schema.optional(Schema.String),
          }),
        ),
      }),
    ),
  }),
});
export type LimrunInstance = typeof Instance.Type;
const decodeInstance = HttpClientResponse.schemaBodyJson(Instance);
const decodeInstances = HttpClientResponse.schemaBodyJson(Schema.Array(Instance));
const decodeFailure = HttpClientResponse.schemaBodyJson(Schema.Struct({ message: Schema.String }));

export class LimrunRequestError extends Schema.TaggedError<LimrunRequestError>()(
  "LimrunRequestError",
  {
    operation: Schema.String,
    status: Schema.optional(Schema.Number),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Limrun ${this.operation} failed${this.status === undefined ? "" : ` (HTTP ${this.status})`}${this.detail ? `: ${this.detail}` : "."}`;
  }
}

/** The calls T3 makes to Limrun's public API for iOS simulators and Android emulators. */
export const makeLimrunApi = (
  http: HttpClient.HttpClient,
  apiKey: string,
  baseUrl = DEFAULT_BASE_URL,
) => {
  const instances = (platform: DevicePlatform) =>
    `${baseUrl.replace(/\/+$/, "")}/v1/${platform}_instances`;
  const send = <A, E>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
  ) =>
    http.execute(request.pipe(HttpClientRequest.bearerToken(apiKey))).pipe(
      Effect.mapError(
        (cause) => new LimrunRequestError({ operation, detail: "Could not reach Limrun.", cause }),
      ),
      Effect.flatMap((response) =>
        response.status < 400
          ? decode(response).pipe(
              Effect.mapError((cause) => new LimrunRequestError({ operation, cause })),
            )
          : decodeFailure(response).pipe(
              Effect.map(({ message }) => ({ detail: message })),
              Effect.orElseSucceed(() => ({})),
              Effect.flatMap((detail) =>
                Effect.fail(
                  new LimrunRequestError({ operation, status: response.status, ...detail }),
                ),
              ),
            ),
      ),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(new LimrunRequestError({ operation, detail: "Limrun did not answer." })),
      }),
    );
  // Limrun starts an instance's id with its platform.
  const one = (id: string) =>
    `${instances(id.startsWith("android_") ? "android" : "ios")}/${encodeURIComponent(id)}`;
  return {
    create: (
      platform: DevicePlatform,
      body: {
        readonly metadata: Readonly<Record<string, unknown>>;
        readonly spec: Readonly<Record<string, unknown>>;
      },
    ) =>
      send(
        "create",
        HttpClientRequest.post(instances(platform)).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
        decodeInstance,
      ),
    get: (id: string) => send("get", HttpClientRequest.get(one(id)), decodeInstance),
    list: (platform: DevicePlatform, labelSelector: string) =>
      send(
        "list",
        HttpClientRequest.get(
          `${instances(platform)}?${new URLSearchParams({ labelSelector, state: "creating,assigned,ready" })}`,
        ),
        decodeInstances,
      ),
    /** Succeeds when the instance is already gone. */
    remove: (id: string) =>
      send("delete", HttpClientRequest.delete(one(id)), () => Effect.void).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.void,
        ),
      ),
  };
};
export type LimrunApi = ReturnType<typeof makeLimrunApi>;
