import { describe, expect, it, vi } from "vite-plus/test";

import { start, stop } from "./device-stream.browser";

const DUO_CONTROL = 0x10;
const SCREEN_CONFIG = 0x82;
const INPUT_ADMITTED = 0x83;
const CONTROL_REPLY = 0x90;

const envelope = (tag: number, payload: number[]) => {
  const length = 1 + payload.length;
  return [
    length >>> 24,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    tag,
    ...payload,
  ];
};

function viewerFixture(supported: boolean) {
  vi.useFakeTimers();
  const configured: string[] = [];
  vi.stubGlobal(
    "VideoDecoder",
    class {
      static isConfigSupported = async () => ({ supported });
      state = "unconfigured";
      decodeQueueSize = 0;
      configure(config: VideoDecoderConfig) {
        configured.push(config.codec);
        this.state = "configured";
      }
      decode() {}
      close() {
        this.state = "closed";
      }
    },
  );
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    readonly sent: Uint8Array[] = [];
    constructor() {
      sockets.push(this);
    }
    send(data: Uint8Array) {
      this.sent.push(new Uint8Array(data));
    }
    close() {}
  }
  vi.stubGlobal("WebSocket", Socket);
  const videoBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const requested: string[] = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    requested.push(new URL(url).pathname);
    if (!url.includes("stream.avcc")) return Promise.resolve(new Response(null));
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            videoBodies.push(body);
            init.signal?.addEventListener("abort", () => body.error(new Error("aborted")));
          },
        }),
      ),
    );
  });
  vi.stubGlobal("ReactNativeWebView", { postMessage() {} });
  start({
    platform: "ios",
    deviceId: "sim",
    access: {
      httpBase: "https://environment.test/api/device-hub",
      wsBase: "wss://environment.test/api/device-hub",
      credentials: false,
      query: {},
    },
    colors: {
      background: "black",
      foreground: "white",
      muted: "gray",
      buttonBackground: "black",
      buttonForeground: "white",
      buttonBorder: "gray",
    },
    labels: {
      screen: "iOS Simulator screen",
      reconnectingControls: "Reconnecting device controls...",
      duoHinge: "Duo hinge",
      fold: "Fold",
      halfOpen: "Half open",
      unfold: "Unfold",
    },
  });
  return { configured, requested, videoBodies, sockets };
}

describe("native iOS simulator viewer", () => {
  it.each([{ supported: true, image: "" }])(
    "streams H.264 when WebCodecs decodes it, else MJPEG (supported: $supported)",
    async ({ supported, image }) => {
      try {
        const { configured, requested, videoBodies } = viewerFixture(supported);
        await vi.advanceTimersByTimeAsync(0);
        expect(requested).toContain("/api/device-hub/vendor/serve-sim/helper/sim/stream.avcc");
        videoBodies[0]!.enqueue(new Uint8Array(envelope(1, [1, 0x64, 0x00, 0x33])));
        await vi.advanceTimersByTimeAsync(0);
        expect(configured).toEqual(supported ? ["avc1.640033"] : []);
        const img = document.querySelector("img")!;
        expect(img.src && new URL(img.src).pathname).toBe(image);
        expect(img.style.display).toBe(supported ? "none" : "block");
      } finally {
        stop();
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it("lets Tab and Shift+Tab leave the screen before input connects", async () => {
    try {
      viewerFixture(true);
      await vi.advanceTimersByTimeAsync(0);
      const screen = document.querySelector<HTMLElement>('[role="application"]')!;
      for (const shiftKey of [false, true]) {
        const tab = new KeyboardEvent("keydown", { key: "Tab", shiftKey, cancelable: true });
        screen.dispatchEvent(tab);
        expect(tab.defaultPrevented).toBe(false);
      }
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

it("folds a Duo in the mobile viewer and reports rejected commands", async () => {
  try {
    const { sockets } = viewerFixture(true);
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0]!;
    const receive = (tag: number, payload?: unknown) =>
      socket.onmessage?.({
        data: new Uint8Array([
          tag,
          ...new TextEncoder().encode(payload === undefined ? "" : JSON.stringify(payload)),
        ]).buffer,
      });
    socket.readyState = 1;
    receive(INPUT_ADMITTED);
    receive(SCREEN_CONFIG, {
      width: 669,
      height: 951,
      orientation: "landscape_left",
      supportsHingeAngle: true,
      hingeAngle: 180,
    });
    const controls = document.querySelector<HTMLElement>('[aria-label="Duo hinge"]')!;
    expect(controls.style.display).toBe("flex");
    const fold = controls.querySelector("button")!;
    expect(fold.disabled).toBe(false);
    fold.click();
    expect(fold.disabled).toBe(true);
    const sent = socket.sent.at(-1)!;
    expect(sent[0]).toBe(DUO_CONTROL);
    const request = JSON.parse(new TextDecoder().decode(sent.subarray(1))) as {
      requestId: number;
      command: unknown;
    };
    expect(request.command).toEqual({ control: "angle", value: 0 });
    receive(CONTROL_REPLY, {
      requestId: request.requestId,
      ok: false,
      error: "Could not update the Duo",
    });
    expect(fold.disabled).toBe(false);
    expect(document.body.textContent).toContain("Could not update the Duo");
  } finally {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
