/**
 * The iOS settings `simctl` has no command for. A local host runs serve-sim's helpers for them;
 * Limrun answers the same commands with its SDK, so `DeviceActions` treats both hosts alike.
 */
import type { Ios } from "@limrun/api";

type InstanceClient = Awaited<ReturnType<typeof Ios.createInstanceClient>>;

/** The part of the SDK's client that device settings use. */
export interface SimulatorClient extends Pick<
  InstanceClient,
  "setVoiceOver" | "setPermission" | "disconnect"
> {
  readonly simctl: (
    ...args: Parameters<InstanceClient["simctl"]>
  ) => Pick<ReturnType<InstanceClient["simctl"]>, "wait">;
}

export const LIMRUN_SETTINGS_HELPERS = {
  serveSimAxSettings: "limrun-ax-settings",
  serveSimCli: "limrun-serve-sim",
};

const ACCESSIBILITY = "com.apple.Accessibility";
const MEDIA_ACCESSIBILITY = "com.apple.mediaaccessibility";
const UIKIT = "com.apple.UIKit";

const TOGGLES = {
  "reduce-motion": { key: "ReduceMotionEnabled", notification: "reduce.motion" },
  "show-borders": { key: "ButtonShapesEnabled", notification: "button.shapes.enabled" },
  "reduce-transparency": {
    key: "EnhancedBackgroundContrastEnabled",
    notification: "enhance.background.contrast",
  },
};
const VOICEOVER_KEY = "VoiceOverTouchEnabled";
const FILTER_ENABLED_KEY = "__Color__.MADisplayFilterCategoryEnabled";
const FILTER_TYPE_KEY = "__Color__.MADisplayFilterType";
const GLASS_KEY = "UIViewGlassLegibilitySetting";
/** The MADisplayFilterType values of MediaAccessibility. */
const FILTER_TYPES: Record<string, number> = {
  grayscale: 1,
  "red-green": 2,
  "green-red": 4,
  "blue-yellow": 8,
};
const PERMISSION_STATUS = { grant: "granted", revoke: "denied", reset: "unset" } as const;

const isKey = <T extends object>(table: T, key: string): key is Extract<keyof T, string> =>
  Object.hasOwn(table, key);

const spawn = async (client: SimulatorClient, args: ReadonlyArray<string>) => {
  const result = await client.simctl(["spawn", "booted", ...args]).wait();
  if (result.code !== 0) throw new Error(result.stderr || `${args[0]} exited ${result.code}`);
  return result.stdout;
};

/** Running apps reread a preference when iOS's own notification for it is posted. */
const writePreferences = async (
  client: SimulatorClient,
  values: ReadonlyArray<readonly [domain: string, key: string, value: number]>,
  notifications: ReadonlyArray<string>,
) => {
  await Promise.all(
    values.map(([domain, key, value]) =>
      spawn(client, ["defaults", "write", domain, key, "-int", String(value)]),
    ),
  );
  await spawn(client, ["notifyutil", ...notifications.flatMap((name) => ["-p", name])]);
};

/** Reads a domain's integers. A domain nobody has written to yet does not exist, so it has none. */
const readPreferences = async (client: SimulatorClient, domain: string) => {
  const output = await spawn(client, ["defaults", "read", domain]).catch((error: unknown) => {
    if (error instanceof Error && error.message.includes("does not exist")) return "";
    throw error;
  });
  return new Map(
    [...output.matchAll(/^ {4}"?([\w.]+)"? = (\d+);$/gm)].map(([, key, value]) => [
      key,
      Number(value),
    ]),
  );
};

const readSettings = async (client: SimulatorClient) => {
  const [accessibility, media, uikit] = await Promise.all(
    [ACCESSIBILITY, MEDIA_ACCESSIBILITY, UIKIT].map((domain) => readPreferences(client, domain)),
  );
  const onOff = (key: string) => (accessibility!.get(key) ? "on" : "off");
  const filter = Object.keys(FILTER_TYPES).find(
    (name) => FILTER_TYPES[name] === media!.get(FILTER_TYPE_KEY),
  );
  return {
    ...Object.fromEntries(Object.entries(TOGGLES).map(([name, { key }]) => [name, onOff(key)])),
    voiceover: onOff(VOICEOVER_KEY),
    "color-filter": (media!.get(FILTER_ENABLED_KEY) && filter) || "none",
    "liquid-glass": uikit!.get(GLASS_KEY) ? "tinted" : "clear",
  };
};

const writeSetting = async (client: SimulatorClient, name: string, value: string) => {
  if (name === "voiceover") return client.setVoiceOver(value === "on");
  if (isKey(TOGGLES, name)) {
    const { key, notification } = TOGGLES[name];
    return writePreferences(
      client,
      [[ACCESSIBILITY, key, value === "on" ? 1 : 0]],
      [`com.apple.accessibility.cache.${notification}`],
    );
  }
  if (name === "liquid-glass")
    return writePreferences(
      client,
      [[UIKIT, GLASS_KEY, value === "tinted" ? 1 : 0]],
      ["UIViewGlassLegibilityUpdateNotification"],
    );
  if (name === "color-filter") {
    const type = FILTER_TYPES[value];
    return writePreferences(
      client,
      [
        ...(type ? [[MEDIA_ACCESSIBILITY, FILTER_TYPE_KEY, type] as const] : []),
        [MEDIA_ACCESSIBILITY, FILTER_ENABLED_KEY, type ? 1 : 0],
        [ACCESSIBILITY, "GrayscaleDisplay", value === "grayscale" ? 1 : 0],
      ],
      [
        "com.apple.mediaaccessibility.displayFilterSettingsChanged",
        "com.apple.accessibility.cache.grayscale",
      ],
    );
  }
  throw new Error(`Unknown setting ${name}`);
};

/** Runs `status` or `set <setting> <value>` and returns what serve-sim's helper would print. */
export const runSettingsHelper = async (
  client: SimulatorClient,
  [command, name, value]: ReadonlyArray<string>,
): Promise<string> => {
  if (command === "status") return JSON.stringify(await readSettings(client));
  if (command !== "set" || !name || !value) throw new Error(`Unknown command ${command}`);
  await writeSetting(client, name, value);
  return "";
};

/** Runs `permissions <decision> notifications <app>`. Limrun restarts SpringBoard to apply it. */
export const runPermissionsHelper = async (
  client: SimulatorClient,
  [command, decision, permission, appId]: ReadonlyArray<string>,
): Promise<string> => {
  if (
    command !== "permissions" ||
    permission !== "notifications" ||
    !appId ||
    !decision ||
    !isKey(PERMISSION_STATUS, decision)
  )
    throw new Error(`Unknown command ${command} ${decision} ${permission}`);
  await client.setPermission(appId, "notifications", PERMISSION_STATUS[decision]);
  return "";
};
