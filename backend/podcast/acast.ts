import { XMLParser } from "fast-xml-parser";

type RssNode = Record<string, unknown>;

const DEFAULT_FEED_TIMEOUT_MS = 5_000;

export interface AcastPodcastConfiguration {
  feedUrl: string;
  episodesUrl: string;
  fallbackTitle: string;
  requestTimeoutMs?: number;
}

export type PodcastFeedFetcher = (
  url: string,
  options: RequestInit,
) => Promise<Pick<Response, "ok" | "text">>;

export interface PodcastEpisode {
  id: string;
  title: string;
  episodeNumber: string | null;
  publishedAt: string;
  duration: string | null;
  description: string;
  episodeUrl: string | null;
  audioUrl: string | null;
  audioMimeType: string | null;
}

export interface PodcastShow {
  title: string;
  subtitle: string;
  summary: string;
  author: string;
  copyright: string;
  language: string;
  keywords: string[];
  imageUrl: string | null;
  acastEpisodesUrl: string;
  feedUrl: string;
  episodes: PodcastEpisode[];
}

const defaultPodcastFeedFetcher: PodcastFeedFetcher = (url, options) =>
  fetch(url, options);

async function readFeedXml(
  configuration: AcastPodcastConfiguration,
  fetchFeed: PodcastFeedFetcher,
): Promise<string> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      const error = new Error(
        `The ${configuration.fallbackTitle} Acast feed request timed out.`,
      );
      reject(error);
      controller.abort(error);
    }, configuration.requestTimeoutMs ?? DEFAULT_FEED_TIMEOUT_MS);
  });

  try {
    const xml = fetchFeed(configuration.feedUrl, {
      cache: "no-store",
      signal: controller.signal,
    }).then((response) => {
      controller.signal.throwIfAborted();
      if (!response.ok) {
        throw new Error(
          `Unable to load the ${configuration.fallbackTitle} Acast feed.`,
        );
      }
      return response.text();
    });

    /* Bound the caller even when the fetch adapter does not forward cancellation. */
    return await Promise.race([xml, deadline]);
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Create a configured Acast RSS loader with an optional fetch adapter. */
export function createAcastPodcastLoader(
  configuration: AcastPodcastConfiguration,
  fetchFeed: PodcastFeedFetcher = defaultPodcastFeedFetcher,
): () => Promise<PodcastShow> {
  return async function getAcastShow(): Promise<PodcastShow> {
    const xml = await readFeedXml(configuration, fetchFeed);

    const parser = new XMLParser({
      attributeNamePrefix: "@_",
      ignoreAttributes: false,
      parseTagValue: false,
      textNodeName: "#text",
    });
    const feed = readRssNode(parser.parse(xml));
    const rss = readRssNode(feed?.rss);
    const channel = readRssNode(rss?.channel);

    if (!channel) {
      throw new Error(
        `The ${configuration.fallbackTitle} Acast feed is missing its channel.`,
      );
    }

    const items = Array.isArray(channel.item) ? channel.item : [channel.item];
    const episodes = items
      .map(readRssNode)
      .filter((item) => item !== undefined)
      .map(mapEpisode);

    return {
      title: readRssText(channel.title) || configuration.fallbackTitle,
      subtitle: readRssText(channel["itunes:subtitle"]) ?? "",
      summary: cleanAcastText(
        readRssText(channel["itunes:summary"]) ??
          readRssText(channel.description) ??
          "",
      ),
      author: readRssText(channel["itunes:author"]) ?? "",
      copyright: readRssText(channel.copyright) ?? "",
      language: readRssText(channel.language) ?? "",
      keywords: splitKeywords(readRssText(channel["itunes:keywords"])),
      imageUrl: cleanTextOrNull(readRssNode(channel.image)?.url),
      acastEpisodesUrl: configuration.episodesUrl,
      feedUrl: configuration.feedUrl,
      episodes,
    };
  };
}

function mapEpisode(episode: RssNode, index: number): PodcastEpisode {
  const title = cleanTextOrNull(episode.title) ?? `Episode ${index + 1}`;
  const episodeUrl = cleanTextOrNull(episode.link);
  const enclosure = readRssNode(episode.enclosure);

  return {
    id: episodeUrl ?? `${title}-${index}`,
    title,
    episodeNumber: readRssText(episode["itunes:episode"]) || null,
    publishedAt: readRssText(episode.pubDate) ?? "",
    duration: readRssText(episode["itunes:duration"]) || null,
    description: cleanAcastText(
      readRssText(episode["itunes:summary"]) ??
        readRssText(episode.description) ??
        "",
    ),
    episodeUrl,
    audioUrl: cleanTextOrNull(enclosure?.["@_url"]),
    audioMimeType: cleanTextOrNull(enclosure?.["@_type"]),
  };
}

function readRssNode(value: unknown): RssNode | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as RssNode;
  }
  return undefined;
}

/** XML text can be stored under #text when its element has attributes. */
function readRssText(value: unknown): string | undefined {
  const text =
    typeof value === "string" ? value : readRssNode(value)?.["#text"];
  return typeof text === "string" ? text : undefined;
}

function splitKeywords(rawKeywords: string | undefined): string[] {
  if (!rawKeywords) return [];
  return rawKeywords
    .split(",")
    .map((keyword) => keyword.trim())
    .filter(Boolean);
}

/** Use null for missing optional RSS text. */
function cleanTextOrNull(value: unknown): string | null {
  const cleanedValue = cleanAcastText(readRssText(value) ?? "");
  return cleanedValue.length > 0 ? cleanedValue : null;
}

/** Strip HTML and Acast's footer for plain-text previews. */
function cleanAcastText(rawAcastHtmlText: string): string {
  return decodeHtmlEntities(rawAcastHtmlText)
    .replace(/<hr\s*\/?>[\s\S]*?Hosted on Acast[\s\S]*$/i, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]*>/g, "")
    .replace(/\u2060/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeHtmlEntities(rawTextWithEntities: string): string {
  return rawTextWithEntities
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (entity, decimal: string) => {
      const codePoint = Number(decimal);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
    });
}
