import { createAcastPodcastLoader } from "./acast";

export const PODCAST_FEED_REVALIDATE_SECONDS = 3600;
export const I_HATE_MUSIC_FEED_URL =
  process.env.I_HATE_MUSIC_FEED_URL?.trim() ||
  "https://feeds.acast.com/public/shows/i-hate-music";

/** Project-specific podcast configuration for the reusable Acast loader. */
export const getIHateMusicShow = createAcastPodcastLoader({
  feedUrl: I_HATE_MUSIC_FEED_URL,
  episodesUrl: "https://shows.acast.com/i-hate-music/episodes",
  fallbackTitle: "I Hate Music",
});
