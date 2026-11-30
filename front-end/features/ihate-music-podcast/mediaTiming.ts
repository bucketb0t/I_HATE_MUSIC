const MEDIA_HAVE_METADATA = 1;

/** Start Acast audio at the video's timestamp during background handoff. */
export async function playAudioFromTimestamp(
  audioElement: HTMLAudioElement,
  seconds: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;

  if (audioElement.readyState < MEDIA_HAVE_METADATA) {
    await waitForAudioMetadata(audioElement, signal);
  }

  if (signal?.aborted) return;

  seekAudioToTimestamp(audioElement, seconds);
  await audioElement.play();
}

function waitForAudioMetadata(
  audioElement: HTMLAudioElement,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    /* Bound metadata waiting so handoff cannot hang. */
    const timeoutId = setTimeout(resolveMetadataWait, 2000);

    function cleanup(): void {
      clearTimeout(timeoutId);
      audioElement.removeEventListener("loadedmetadata", resolveMetadataWait);
      audioElement.removeEventListener("error", rejectMetadataWait);
      signal?.removeEventListener("abort", resolveMetadataWait);
    }

    function resolveMetadataWait(): void {
      cleanup();
      resolve();
    }

    function rejectMetadataWait(): void {
      cleanup();
      reject(new Error("Audio metadata could not be loaded."));
    }

    audioElement.addEventListener("loadedmetadata", resolveMetadataWait);
    audioElement.addEventListener("error", rejectMetadataWait);
    signal?.addEventListener("abort", resolveMetadataWait, { once: true });
    audioElement.load();
  });
}

/** Clamp timestamps and tolerate browsers rejecting early seeks. */
export function seekAudioToTimestamp(
  audioElement: HTMLAudioElement,
  seconds: number,
): void {
  if (!Number.isFinite(seconds)) return;

  try {
    audioElement.currentTime = Math.max(0, seconds);
  } catch {}
}
