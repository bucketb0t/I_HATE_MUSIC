import { unstable_cache } from "next/cache";
import { connection } from "next/server";
import IHateMusicPodcastPage from "@/front-end/features/ihate-music-podcast/IHateMusicPodcastPage";
import type { PodcastShow } from "@/backend/podcast/acast";
import {
  getIHateMusicShow,
  I_HATE_MUSIC_FEED_URL,
  PODCAST_FEED_REVALIDATE_SECONDS,
} from "@/backend/podcast/i-hate-music";

const getCachedPodcastShow = unstable_cache(
  getIHateMusicShow,
  ["i-hate-music-archive", I_HATE_MUSIC_FEED_URL],
  { revalidate: PODCAST_FEED_REVALIDATE_SECONDS },
);

export const metadata = {
  title: "I Hate Music Podcast | Earth In Sound",
  description: "Latest I Hate Music podcast episodes from Acast.",
};

export default async function PodcastPage() {
  // Cache the archive data, not a temporary outage screen.
  await connection();
  const show = await loadPodcastShowSafely();
  return <IHateMusicPodcastPage show={show} />;
}

async function loadPodcastShowSafely(): Promise<PodcastShow | null> {
  try {
    return await getCachedPodcastShow();
  } catch {
    /* An outage only reaches this fallback when no cached archive is available. */
    return null;
  }
}
