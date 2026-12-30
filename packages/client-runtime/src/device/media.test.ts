import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createDeviceMedia } from "./media.ts";

class Track extends EventTarget {
  readyState = "live";
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
}

const ALL = ["speaker", "microphone", "camera"];
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("device media", () => {
  let tracks: Track[];
  let getUserMedia: ReturnType<typeof vi.fn>;
  let page: EventTarget;
  /** Whether the user has clicked or typed in the page. */
  let activated: boolean;
  beforeEach(() => {
    vi.useFakeTimers();
    tracks = [];
    getUserMedia = vi.fn(async () => {
      const track = new Track();
      tracks.push(track);
      return { getTracks: () => [track] };
    });
    page = new EventTarget();
    activated = true;
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("document", page);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup() {
    const sent: Array<Record<string, unknown>> = [];
    const onSound = vi.fn();
    const media = createDeviceMedia({
      send: (message) => {
        sent.push(JSON.parse(message) as Record<string, unknown>);
        return true;
      },
      onSound,
    });
    const connect = (sessionId: string, supported: ReadonlyArray<string> = ALL) => {
      const transceivers: Array<{ kind: string; direction: string; replaceTrack: unknown }> = [];
      const video = {
        muted: true,
        playing: false,
        async play() {
          this.playing = this.muted || activated;
          if (!this.playing) throw Object.assign(new Error(), { name: "NotAllowedError" });
        },
      };
      const connection = {
        addTransceiver(kind: string, init: { direction: string }) {
          const replaceTrack = vi.fn(async () => {});
          transceivers.push({ kind, direction: init.direction, replaceTrack });
          return { sender: { replaceTrack } };
        },
      };
      media.offer(connection as unknown as RTCPeerConnection, sessionId, supported);
      media.answered();
      media.play(video as unknown as HTMLVideoElement);
      return { transceivers, video };
    };
    return { media, sent, connect, onSound };
  }

  const asks = (
    type: "cameraRequest" | "microphoneRequest",
    active: boolean,
    facingMode?: string,
  ) => JSON.stringify({ type, active, ...(facingMode ? { facingMode } : {}) });

  it("only plays the video of a host that lists no media", async () => {
    const { media, sent, connect, onSound } = setup();
    const { transceivers, video } = connect("one", []);
    media.receive(asks("cameraRequest", true));
    await settle();
    expect(transceivers).toEqual([]);
    expect(sent).toEqual([]);
    expect(onSound).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(video).toMatchObject({ muted: true, playing: true });
  });

  it("plays sound until the user mutes it, also after a reconnect", () => {
    const { media, sent, connect, onSound } = setup();
    const first = connect("one");
    expect(first.video.muted).toBe(false);
    media.setSound(false);
    expect(first.video.muted).toBe(true);
    media.peerClosed();
    expect(connect("two").video.muted).toBe(true);
    expect(sent).toEqual([
      { type: "speakerAudio", sessionId: "one", enabled: true },
      { type: "speakerAudio", sessionId: "one", enabled: false },
      { type: "speakerAudio", sessionId: "two", enabled: false },
    ]);
    expect(onSound.mock.calls).toEqual([[true], [false]]);
  });

  it("shows the picture at once when the browser holds sound back until a click", async () => {
    activated = false;
    const { connect } = setup();
    const { video } = connect("one");
    await settle();
    expect(video).toMatchObject({ muted: true, playing: true });
    activated = true;
    page.dispatchEvent(new Event("pointerup"));
    await settle();
    expect(video).toMatchObject({ muted: false, playing: true });
  });

  it("keeps a muted device muted when the user clicks", async () => {
    activated = false;
    const { media, connect } = setup();
    const { video } = connect("one");
    await settle();
    media.setSound(false);
    activated = true;
    page.dispatchEvent(new Event("pointerup"));
    await settle();
    expect(video.muted).toBe(true);
  });

  it("asks the browser when an app wants the camera, and stops when the app is done", async () => {
    const { media, sent, connect } = setup();
    connect("one");
    await settle();
    expect(getUserMedia).not.toHaveBeenCalled();
    media.receive(asks("cameraRequest", true, "user"));
    await settle();
    expect(getUserMedia).toHaveBeenCalledWith({
      video: { frameRate: { ideal: 30, max: 30 }, facingMode: { ideal: "user" } },
    });
    expect(sent.at(-1)).toEqual({ type: "cameraResult", granted: true });
    media.receive(asks("cameraRequest", false));
    await settle();
    expect(tracks.map((track) => track.readyState)).toEqual(["ended"]);
  });

  it.each(["socketClosed", "peerClosed"] as const)("stops recording on %s", async (lost) => {
    const { media, connect } = setup();
    connect("one");
    media.receive(asks("microphoneRequest", true));
    await settle();
    expect(tracks[0]!.readyState).toBe("live");
    media[lost]();
    await settle();
    expect(tracks[0]!.readyState).toBe("ended");
  });

  it("drops a capture the user allowed after the app was done", async () => {
    const { media, sent, connect } = setup();
    let allow = () => {};
    getUserMedia.mockImplementation(
      () =>
        new Promise((resolve) => {
          const track = new Track();
          tracks.push(track);
          allow = () => resolve({ getTracks: () => [track] });
        }),
    );
    const { transceivers } = connect("one");
    media.receive(asks("microphoneRequest", true));
    await settle();
    media.receive(asks("microphoneRequest", false));
    allow();
    await settle();
    expect(tracks[0]!.readyState).toBe("ended");
    expect(transceivers[0]!.replaceTrack).not.toHaveBeenCalledWith(tracks[0]);
    expect(sent.some((message) => message.type === "microphoneStart")).toBe(false);
  });

  it("captures again when the app switches cameras", async () => {
    const { media, connect } = setup();
    connect("one");
    media.receive(asks("cameraRequest", true, "user"));
    await settle();
    media.receive(asks("cameraRequest", true, "environment"));
    await settle();
    expect(tracks.map((track) => track.readyState)).toEqual(["ended", "live"]);
  });

  it("reports a refused camera once, and asks again only when an app does", async () => {
    const { media, sent, connect } = setup();
    connect("one");
    getUserMedia.mockRejectedValueOnce(new Error("NotAllowedError"));
    media.receive(asks("cameraRequest", true, "user"));
    await settle();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(sent.at(-1)).toEqual({ type: "cameraResult", granted: false });
    media.receive(asks("cameraRequest", true, "user"));
    await settle();
    expect(sent.at(-1)).toEqual({ type: "cameraResult", granted: true });
  });

  it("gives the app black frames when the user stops the camera from the browser", async () => {
    const { media, sent, connect } = setup();
    connect("one");
    media.receive(asks("cameraRequest", true, "user"));
    await settle();
    tracks[0]!.dispatchEvent(new Event("ended"));
    await settle();
    expect(sent.at(-1)).toEqual({ type: "cameraResult", granted: false });
    expect(getUserMedia).toHaveBeenCalledOnce();
  });
});
