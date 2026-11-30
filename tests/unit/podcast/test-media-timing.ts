import assert from "node:assert/strict";

import {
  playAudioFromTimestamp,
  seekAudioToTimestamp,
} from "../../../front-end/features/ihate-music-podcast/mediaTiming";

/** Test safe timestamps and browser media errors using audio fakes. */
export async function runMediaTimingTests(): Promise<void> {
  let playCount = 0;
  const playableAudio = {
    currentTime: 12,
    readyState: 1,
    play: async () => {
      playCount += 1;
    },
  } as unknown as HTMLAudioElement;

  seekAudioToTimestamp(playableAudio, -5);
  assert.equal(
    playableAudio.currentTime,
    0,
    "negative seeks should clamp to zero",
  );

  seekAudioToTimestamp(playableAudio, Number.NaN);
  assert.equal(
    playableAudio.currentTime,
    0,
    "non-finite seeks should be ignored",
  );

  await playAudioFromTimestamp(playableAudio, 42.5);
  assert.equal(playableAudio.currentTime, 42.5);
  assert.equal(playCount, 1, "timestamp playback should start the audio once");

  const rejectingAudio = {
    currentTime: 0,
    readyState: 1,
    play: async () => {
      throw new Error("play blocked");
    },
  } as unknown as HTMLAudioElement;
  await assert.rejects(
    () => playAudioFromTimestamp(rejectingAudio, 3),
    /play blocked/,
    "playback errors should reach the controller that displays them",
  );

  const unseekableAudio = { readyState: 1 } as HTMLAudioElement;
  Object.defineProperty(unseekableAudio, "currentTime", {
    set() {
      throw new Error("seek blocked");
    },
  });
  assert.doesNotThrow(
    () => seekAudioToTimestamp(unseekableAudio, 10),
    "browser seek failures should be contained",
  );

  await testPendingAudioHandoff();
}

async function testPendingAudioHandoff(): Promise<void> {
  let playCount = 0;
  let loadCount = 0;
  const audio = Object.assign(new EventTarget(), {
    currentTime: 0,
    readyState: 0,
    async play() {
      playCount += 1;
    },
    load() {
      loadCount += 1;
    },
  }) as unknown as HTMLAudioElement;

  const successfulHandoff = playAudioFromTimestamp(audio, 10);
  assert.equal(playCount, 0, "playback should wait for metadata");
  audio.dispatchEvent(new Event("loadedmetadata"));
  await successfulHandoff;
  assert.equal(audio.currentTime, 10);
  assert.equal(playCount, 1);

  const controller = new AbortController();
  const cancelledHandoff = playAudioFromTimestamp(audio, 20, controller.signal);
  controller.abort();
  await cancelledHandoff;
  audio.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(audio.currentTime, 10, "cancelled handoff should not seek");
  assert.equal(playCount, 1, "late metadata should not restart audio");

  await playAudioFromTimestamp(audio, 30, controller.signal);
  assert.equal(
    loadCount,
    2,
    "already cancelled handoffs should not load audio",
  );

  const newController = new AbortController();
  const replacedHandoff = playAudioFromTimestamp(
    audio,
    40,
    newController.signal,
  );
  audio.dispatchEvent(new Event("loadedmetadata"));
  newController.abort();
  await replacedHandoff;
  assert.equal(playCount, 1, "cancellation should be checked after metadata");
}
