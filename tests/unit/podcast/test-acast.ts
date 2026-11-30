import assert from "node:assert/strict";

import {
  createAcastPodcastLoader,
  type AcastPodcastConfiguration,
  type PodcastFeedFetcher,
} from "../../../backend/podcast/acast";
import { getIHateMusicShow } from "../../../backend/podcast/i-hate-music";

async function withMockedFetch<T>(
  response: Pick<Response, "ok" | "text">,
  action: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () => response as Response) as typeof fetch;

  try {
    return await action();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/** Test RSS normalization, optional-field defaults, and feed errors. */
export async function runAcastTests(): Promise<void> {
  const feedXml = `
    <rss>
      <channel>
        <title>I Hate Music Test</title>
        <description><![CDATA[<p>Show &amp; summary</p>]]></description>
        <copyright>Earth In Sound</copyright>
        <language>en</language>
        <itunes:author>Test Host</itunes:author>
        <itunes:keywords>music, production, , metal</itunes:keywords>
        <itunes:subtitle>Test subtitle</itunes:subtitle>
        <image><url>https://example.com/cover.jpg</url></image>
        <item>
          <title>Episode &amp; One</title>
          <link>https://example.com/episode-one</link>
          <pubDate>Mon, 01 Jan 2024 12:00:00 GMT</pubDate>
          <itunes:episode>7</itunes:episode>
          <itunes:duration>01:02:03</itunes:duration>
          <itunes:summary><![CDATA[<p>Episode details</p><hr/>Hosted on Acast. See acast.com/privacy]]></itunes:summary>
          <enclosure url="https://example.com/audio.mp3" type="audio/mpeg" length="123" />
        </item>
      </channel>
    </rss>
  `;

  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  let requestedInit: RequestInit | undefined;
  globalThis.fetch = (async (input, init) => {
    requestedUrl = String(input);
    requestedInit = init;
    return {
      ok: true,
      text: async () => feedXml,
    } as Response;
  }) as typeof fetch;

  try {
    const show = await getIHateMusicShow();

    assert.equal(
      requestedUrl,
      "https://feeds.acast.com/public/shows/i-hate-music",
    );
    assert.equal(requestedInit?.cache, "no-store");
    assert.equal(show.title, "I Hate Music Test");
    assert.equal(show.summary, "Show & summary");
    assert.deepEqual(show.keywords, ["music", "production", "metal"]);
    assert.equal(show.imageUrl, "https://example.com/cover.jpg");
    assert.equal(
      show.episodes.length,
      1,
      "one RSS item should become an array",
    );
    assert.deepEqual(show.episodes[0], {
      id: "https://example.com/episode-one",
      title: "Episode & One",
      episodeNumber: "7",
      publishedAt: "Mon, 01 Jan 2024 12:00:00 GMT",
      duration: "01:02:03",
      description: "Episode details",
      episodeUrl: "https://example.com/episode-one",
      audioUrl: "https://example.com/audio.mp3",
      audioMimeType: "audio/mpeg",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  let configuredFeedUrl = "";
  const getConfiguredShow = createAcastPodcastLoader(
    {
      feedUrl: "https://feeds.example.com/another-band",
      episodesUrl: "https://shows.example.com/another-band",
      fallbackTitle: "Another Band Podcast",
    },
    async (url) => {
      configuredFeedUrl = url;
      return {
        ok: true,
        text: async () =>
          "<rss><channel><item><title>Episode</title></item></channel></rss>",
      };
    },
  );
  const configuredShow = await getConfiguredShow();

  assert.equal(configuredFeedUrl, "https://feeds.example.com/another-band");
  assert.equal(configuredShow.title, "Another Band Podcast");
  assert.equal(
    configuredShow.acastEpisodesUrl,
    "https://shows.example.com/another-band",
  );

  const sparseShow = await withMockedFetch(
    {
      ok: true,
      text: async () => `
        <rss>
          <channel>
            <item><description>Description only</description></item>
            <item><title>Second episode</title></item>
          </channel>
        </rss>
      `,
    },
    () => getIHateMusicShow(),
  );

  assert.equal(sparseShow.title, "I Hate Music");
  assert.equal(sparseShow.subtitle, "");
  assert.equal(sparseShow.imageUrl, null);
  assert.deepEqual(sparseShow.keywords, []);
  assert.equal(sparseShow.episodes.length, 2);
  assert.deepEqual(sparseShow.episodes[0], {
    id: "Episode 1-0",
    title: "Episode 1",
    episodeNumber: null,
    publishedAt: "",
    duration: null,
    description: "Description only",
    episodeUrl: null,
    audioUrl: null,
    audioMimeType: null,
  });

  const mixedShow = await withMockedFetch(
    {
      ok: true,
      text: async () => `
        <rss>
          <channel>
            <title>2026</title>
            <itunes:keywords>42</itunes:keywords>
            <item>
              <title>2026</title>
              <itunes:episode>007</itunes:episode>
              <itunes:duration>3600</itunes:duration>
              <description><![CDATA[Preview &#65; &#9999999;]]></description>
            </item>
            <item />
            <item><title lang="en">Another episode</title></item>
            <item><title><unexpected /></title></item>
          </channel>
        </rss>
      `,
    },
    () => getIHateMusicShow(),
  );

  assert.equal(mixedShow.title, "2026");
  assert.deepEqual(mixedShow.keywords, ["42"]);
  assert.deepEqual(
    mixedShow.episodes.map(({ title }) => title),
    ["2026", "Another episode", "Episode 3"],
    "irregular entries should not hide other episodes",
  );
  assert.equal(mixedShow.episodes[0].episodeNumber, "007");
  assert.equal(mixedShow.episodes[0].duration, "3600");
  assert.equal(mixedShow.episodes[0].description, "Preview A &#9999999;");

  await assert.rejects(
    () =>
      withMockedFetch({ ok: false, text: async () => "" }, async () =>
        getIHateMusicShow(),
      ),
    /Unable to load the I Hate Music Acast feed/,
  );

  await assert.rejects(
    () =>
      withMockedFetch({ ok: true, text: async () => "<rss />" }, async () =>
        getIHateMusicShow(),
      ),
    /missing its channel/,
  );

  await testFeedDeadline();
}

async function testFeedDeadline(): Promise<void> {
  const configuration: AcastPodcastConfiguration = {
    feedUrl: "https://example.com/feed",
    episodesUrl: "https://example.com/episodes",
    fallbackTitle: "Slow Podcast",
    requestTimeoutMs: 20,
  };
  const stalledFetchers: PodcastFeedFetcher[] = [
    () => new Promise(() => {}),
    async () => ({ ok: true, text: () => new Promise(() => {}) }),
  ];

  for (const stalledFetch of stalledFetchers) {
    let signal: AbortSignal | null | undefined;
    const loadShow = createAcastPodcastLoader(configuration, (url, options) => {
      signal = options.signal;
      return stalledFetch(url, options);
    });

    await assert.rejects(loadShow, /Slow Podcast Acast feed request timed out/);
    assert.equal(
      signal?.aborted,
      true,
      "a timed-out request should be aborted",
    );
  }
}
