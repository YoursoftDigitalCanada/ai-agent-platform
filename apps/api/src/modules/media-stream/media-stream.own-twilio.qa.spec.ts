/**
 * QA round 2 part B (platform): a media stream connection may act only on the stream it started.
 * OWNTW-BUG-1 asserts the correct behaviour and is expected to FAIL until fixed.
 */
import { MediaStreamService } from "./media-stream.service";

function setup() {
  const lifecycle = {
    start: jest.fn(async (event: any) => ({ id: `session-${event.start.streamSid}` })),
    stop: jest.fn(async () => ({ ok: true })),
    disconnect: jest.fn(async () => undefined),
  };
  const audioPackets = { process: jest.fn(() => ({ ok: true })) };
  const realtime = { start: jest.fn(async () => undefined), media: jest.fn(), stop: jest.fn(async () => undefined) };
  const recordings = { startForSession: jest.fn(async () => undefined), stopForStream: jest.fn(async () => null) };
  const webhookAuth = { assertStreamOwner: jest.fn(async () => undefined) };
  const service = new MediaStreamService(lifecycle as never, audioPackets as never, realtime as never, recordings as never, webhookAuth as never);
  return { service, lifecycle, audioPackets, realtime, recordings, webhookAuth };
}

const start = (callSid: string, streamSid: string) => ({ event: "start", streamSid, start: { callSid, streamSid, accountSid: "AC", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
const stop = (streamSid: string) => ({ event: "stop", streamSid, stop: { callSid: "CA", accountSid: "AC" } });
const media = (streamSid: string) => ({ event: "media", streamSid, media: { track: "inbound", chunk: "1", timestamp: "0", payload: "AAAA" } });

describe("QA MediaStreamService own-account isolation", () => {
  it("OWNTW-BUG-1: a connection signed by organisation A cannot stop, record-stop or inject audio into the stream of organisation B", async () => {
    const { service, lifecycle, realtime, recordings } = setup();
    // Connection of business A, authenticated with A's credential, owns stream MZ_A.
    service.registerConnection("conn-a", { credentialId: "credential-a" });
    await service.handleEvent("conn-a", start("CA_A", "MZ_A"), () => true, () => undefined);
    // Business B's stream MZ_B belongs to another connection. A's connection names it.
    realtime.media.mockClear();
    await service.handleEvent("conn-a", media("MZ_B")).catch(() => undefined);
    await service.handleEvent("conn-a", stop("MZ_B")).catch(() => undefined);
    expect(realtime.media).not.toHaveBeenCalledWith("MZ_B", expect.anything());
    expect(realtime.stop).not.toHaveBeenCalledWith("MZ_B");
    expect(recordings.stopForStream).not.toHaveBeenCalledWith("MZ_B");
    expect(lifecycle.stop).not.toHaveBeenCalledWith(expect.objectContaining({ streamSid: "MZ_B" }));
  });

  it("its own stream still works: media and stop for the stream it started are processed", async () => {
    const { service, lifecycle, realtime } = setup();
    service.registerConnection("conn-a", { credentialId: "credential-a" });
    await service.handleEvent("conn-a", start("CA_A", "MZ_A"), () => true, () => undefined);
    await service.handleEvent("conn-a", media("MZ_A"));
    expect(realtime.media).toHaveBeenCalledWith("MZ_A", "AAAA");
    await service.handleEvent("conn-a", stop("MZ_A"));
    expect(lifecycle.stop).toHaveBeenCalledWith(expect.objectContaining({ streamSid: "MZ_A" }));
  });
});
