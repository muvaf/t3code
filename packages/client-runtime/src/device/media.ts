import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

type CaptureKind = "microphone" | "camera";

const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["cameraRequest", "microphoneRequest"]),
      active: Schema.Boolean,
      facingMode: Schema.optionalKey(Schema.Literals(["user", "environment"])),
    }),
  ),
);

interface Capture {
  /** An app on the device is using it. */
  requested: boolean;
  sender: RTCRtpSender | null;
  track: MediaStreamTrack | null;
  /** The camera side `track` was captured for. */
  trackFacing: "user" | "environment" | undefined;
  facing: "user" | "environment" | undefined;
  /** Changes run one at a time, so that a slow permission prompt cannot undo a later one. */
  queue: Promise<void>;
}

export interface DeviceMedia {
  /** Adds the media sections to an offer, after the screen's. */
  readonly offer: (
    connection: RTCPeerConnection,
    sessionId: string,
    supported: ReadonlyArray<string>,
  ) => void;
  /** The device answered the offer, so it knows the session. */
  readonly answered: () => void;
  /** Plays the screen's video, with the device's sound when it is on. */
  readonly play: (video: HTMLVideoElement) => void;
  readonly peerClosed: () => void;
  readonly socketOpened: () => void;
  readonly socketClosed: () => void;
  /** A text message from the input socket. */
  readonly receive: (message: string) => void;
  readonly setSound: (on: boolean) => void;
}

/**
 * The device's sound, and this viewer's microphone and camera, beside the screen's WebRTC feed.
 * Hosts that support it list the kinds in their stream settings. When an app on the device uses the
 * microphone or camera, the browser asks the user, and the capture ends when the app is done.
 */
export function createDeviceMedia(options: {
  /** False when the input socket cannot take the message. */
  readonly send: (message: string) => boolean;
  /** Whether sound is on, or null when the host sends none. */
  readonly onSound: (on: boolean | null) => void;
}): DeviceMedia {
  let sound = true;
  let hasSound = false;
  let session: { readonly id: string; readonly hasMedia: boolean } | null = null;
  let ready = false;
  let playing: HTMLVideoElement | null = null;
  let stopWaiting = () => {};
  const captures: Record<CaptureKind, Capture> = {
    microphone: emptyCapture(),
    camera: emptyCapture(),
  };
  const send = (message: object) => options.send(JSON.stringify(message));

  /** Names the stream to the input socket's end, which joins the two, and says whether to send sound. */
  const announce = () => {
    if (!ready || !session?.hasMedia) return;
    send({ type: "speakerAudio", sessionId: session.id, enabled: hasSound && sound });
  };

  const play = (video: HTMLVideoElement) => {
    stopWaiting();
    playing = video;
    video.muted = !(hasSound && sound);
    video.play().catch((cause: unknown) => {
      if (playing !== video || video.muted || (cause as Error).name !== "NotAllowedError") return;
      // Browsers play sound only once the user has clicked or typed in the page. Until then, the
      // picture must not wait for it.
      const retry = () => play(video);
      document.addEventListener("pointerup", retry, { capture: true });
      document.addEventListener("keydown", retry, { capture: true });
      stopWaiting = () => {
        document.removeEventListener("pointerup", retry, { capture: true });
        document.removeEventListener("keydown", retry, { capture: true });
        stopWaiting = () => {};
      };
      video.muted = true;
      video.play().catch(() => {});
    });
  };

  const release = async (capture: Capture) => {
    const { track, sender } = capture;
    capture.track = null;
    // First, so the recording light goes out even when the peer is gone.
    track?.stop();
    await sender?.replaceTrack(null).catch(() => {});
  };

  /** The app gets black frames instead of none. */
  const refuseCamera = () => send({ type: "cameraResult", granted: false });

  /** Starts or stops a capture to match what the apps on the device use. */
  const reconcile = (kind: CaptureKind) => {
    const capture = captures[kind];
    capture.queue = capture.queue
      .then(async () => {
        const { sender, facing } = capture;
        const current = () =>
          capture.requested &&
          sender !== null &&
          capture.sender === sender &&
          capture.facing === facing;
        if (!current()) {
          const wasSending = capture.track !== null;
          await release(capture);
          if (kind === "microphone" && wasSending)
            send({ type: "microphoneStop", id: "microphone" });
          return;
        }
        if (capture.track?.readyState !== "live" || capture.trackFacing !== facing) {
          await release(capture);
          const track = await captureTrack(kind, facing);
          if (!current()) {
            track?.stop();
            return;
          }
          if (!track) {
            if (kind === "camera") refuseCamera();
            return;
          }
          capture.track = track;
          capture.trackFacing = facing;
          // The user can end a capture from the browser's own controls.
          track.addEventListener("ended", () => {
            if (capture.track !== track) return;
            capture.requested = false;
            if (kind === "camera") refuseCamera();
            reconcile(kind);
          });
          await sender!.replaceTrack(track);
        }
        if (!current()) return;
        if (kind === "microphone") send({ type: "microphoneStart", id: "microphone" });
        else send({ type: "cameraResult", granted: true });
      })
      .catch(() => {});
  };

  /** Ends the captures of a lost connection. The device asks again on the next one. */
  const forgetRequests = () => {
    for (const kind of ["microphone", "camera"] as const) {
      if (!captures[kind].requested) continue;
      captures[kind].requested = false;
      reconcile(kind);
    }
  };

  return {
    offer(connection, sessionId, supported) {
      const microphone = supported.includes("microphone");
      const camera = supported.includes("camera");
      const hadSound = hasSound;
      hasSound = supported.includes("speaker");
      session = { id: sessionId, hasMedia: hasSound || microphone || camera };
      ready = false;
      // The microphone and camera sections stay empty until a capture starts, which needs no new offer.
      if (hasSound || microphone) {
        const { sender } = connection.addTransceiver("audio", {
          direction: hasSound && microphone ? "sendrecv" : hasSound ? "recvonly" : "sendonly",
        });
        captures.microphone.sender = microphone ? sender : null;
      }
      captures.camera.sender = camera
        ? connection.addTransceiver("video", { direction: "sendonly" }).sender
        : null;
      if (hasSound !== hadSound) options.onSound(hasSound ? sound : null);
    },
    answered() {
      ready = true;
      announce();
    },
    play,
    peerClosed() {
      stopWaiting();
      playing = null;
      session = null;
      ready = false;
      forgetRequests();
      captures.microphone.sender = null;
      captures.camera.sender = null;
    },
    socketOpened: announce,
    socketClosed: forgetRequests,
    receive(message) {
      const request = decodeRequest(message);
      if (Option.isNone(request)) return;
      const kind = request.value.type === "cameraRequest" ? "camera" : "microphone";
      captures[kind].requested = request.value.active;
      captures[kind].facing = request.value.facingMode;
      reconcile(kind);
    },
    setSound(on) {
      if (!hasSound || sound === on) return;
      sound = on;
      options.onSound(on);
      if (playing) play(playing);
      announce();
    },
  };
}

function emptyCapture(): Capture {
  return {
    requested: false,
    sender: null,
    track: null,
    trackFacing: undefined,
    facing: undefined,
    queue: Promise.resolve(),
  };
}

/** Null when the user or the system refuses, or the page's origin may not record. */
async function captureTrack(
  kind: CaptureKind,
  facing: Capture["facing"],
): Promise<MediaStreamTrack | null> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(
      kind === "microphone"
        ? { audio: true }
        : {
            video: {
              frameRate: { ideal: 30, max: 30 },
              ...(facing ? { facingMode: { ideal: facing } } : {}),
            },
          },
    );
    return stream.getTracks()[0] ?? null;
  } catch {
    return null;
  }
}
