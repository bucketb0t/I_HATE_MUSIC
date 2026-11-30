const feedUrl = process.env.I_HATE_MUSIC_FEED_URL;
const feedXml = `
  <rss>
    <channel>
      <title>I Hate Music</title>
      <item><title>Fixture Episode</title></item>
    </channel>
  </rss>
`;
const fetchOtherRequests = globalThis.fetch;

globalThis.fetch = (input, options) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== feedUrl) return fetchOtherRequests(input, options);

  return Promise.resolve(
    new Response(feedXml, {
      headers: { "Content-Type": "application/rss+xml" },
    }),
  );
};
