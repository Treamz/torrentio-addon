const Bottleneck = require('bottleneck');
const { addonBuilder } = require('stremio-addon-sdk');
const { Type } = require('./lib/types');
const { dummyManifest } = require('./lib/manifest');
const { cacheWrapStream, invalidateStreamCache } = require('./lib/cache');
const { toStreamInfo, applyStaticInfo } = require('./lib/streamInfo');
const repository = require('./lib/repository');
const applySorting = require('./lib/sort');
const applyFilters = require('./lib/filter');
const { applyMochs, getMochCatalog, getMochItemMeta } = require('./moch/moch');
const onDemandScraper = require('./lib/onDemandScraper');

const CACHE_MAX_AGE = process.env.CACHE_MAX_AGE || 4 * 60 * 60; // 4 hours in seconds
const CACHE_MAX_AGE_EMPTY = 30 * 60; // 30 minutes
const STALE_REVALIDATE_AGE = 4 * 60 * 60; // 4 hours
const STALE_ERROR_AGE = 7 * 24 * 60 * 60; // 7 days
const ENABLE_ON_DEMAND_SCRAPING = process.env.ENABLE_ON_DEMAND_SCRAPING === 'true';
// One fill per title per process. A season pack that does not contain the
// requested episode must not invalidate the cache and start another fill on
// every refresh.
const rutrackerFilledAt = new Map();
const RUTRACKER_FILL_TTL_MS = 6 * 60 * 60 * 1000;
// Long enough for the index (a few seconds) and a couple of metadata fetches.
// Stremio caches whatever this request returns, so a fill that only finishes
// afterwards is invisible until that cache expires.
const RUTRACKER_FILL_MS = parseInt(process.env.RUTRACKER_FILL_MS || '30000', 10);

const builder = new addonBuilder(dummyManifest());
const limiter = new Bottleneck({
  maxConcurrent: process.env.LIMIT_MAX_CONCURRENT || 20,
  highWater: process.env.LIMIT_QUEUE_SIZE || 50,
  strategy: Bottleneck.strategy.OVERFLOW
});

builder.defineStreamHandler((args) => {
  if (!args.id.match(/tt\d+/i) && !args.id.match(/kitsu:\d+/i)) {
    return Promise.resolve({ streams: [] });
  }

  return cacheWrapStream(args.id, () => limiter.schedule(() => streamHandler(args)
      .then(records => records
          .sort((a, b) => b.torrent.seeders - a.torrent.seeders || b.torrent.uploadDate - a.torrent.uploadDate)
          .map(record => toStreamInfo(record)))))
      .then(streams => applyFilters(streams, args.extra))
      .then(streams => applySorting(streams, args.extra))
      .then(streams => applyStaticInfo(streams))
      .then(streams => applyMochs(streams, args.extra))
      .then(streams => ({
        streams: streams,
        cacheMaxAge: streams.length ? CACHE_MAX_AGE : CACHE_MAX_AGE_EMPTY,
        staleRevalidate: STALE_REVALIDATE_AGE,
        staleError: STALE_ERROR_AGE
      }))
      .catch(error => {
        return Promise.reject(`Failed request ${args.id}: ${error}`);
      });
});

builder.defineCatalogHandler((args) => {
  const mochKey = args.id.replace("torrentio-", '');
  console.log(`Incoming catalog ${args.id} request with skip=${args.extra.skip || 0}`)
  return getMochCatalog(mochKey, args.extra)
      .then(metas => ({
        metas: metas,
        cacheMaxAge: 0
      }))
      .catch(error => {
        return Promise.reject(`Failed retrieving catalog ${args.id}: ${JSON.stringify(error)}`);
      });
})

builder.defineMetaHandler((args) => {
  const [mochKey, metaId] = args.id.split(':');
  console.log(`Incoming debrid meta ${args.id} request`)
  return getMochItemMeta(mochKey, metaId, args.extra)
      .then(meta => ({
        meta: meta,
        cacheMaxAge: CACHE_MAX_AGE
      }))
      .catch(error => {
        return Promise.reject(`Failed retrieving catalog meta ${args.id}: ${JSON.stringify(error)}`);
      });
})

async function streamHandler(args) {
  if (args.type === Type.MOVIE) {
    return movieRecordsHandler(args);
  } else if (args.type === Type.SERIES) {
    return seriesRecordsHandler(args);
  }
  return Promise.reject('not supported type');
}

async function seriesRecordsHandler(args) {
  if (args.id.match(/^tt\d+:\d+:\d+$/)) {
    const parts = args.id.split(':');
    const imdbId = parts[0];
    const season = parts[1] !== undefined ? parseInt(parts[1], 10) : 1;
    const episode = parts[2] !== undefined ? parseInt(parts[2], 10) : 1;
    let results = await repository.getImdbIdSeriesEntries(imdbId, season, episode);

    // Trigger on-demand scraping if no results found and feature is enabled
    if (ENABLE_ON_DEMAND_SCRAPING && (!results || results.length === 0)) {
      console.log(`No results found for ${imdbId} S${season}E${episode}, triggering on-demand scrape...`);
      await onDemandScraper.scrapeByImdbId(imdbId, Type.SERIES);
      // Re-query after scraping
      results = await repository.getImdbIdSeriesEntries(imdbId, season, episode);
    }
    results = await ensureRutracker(results, imdbId, Type.SERIES, `${imdbId}:${season}:${episode}`,
        () => repository.getImdbIdSeriesEntries(imdbId, season, episode));

    return results;
  } else if (args.id.match(/^kitsu:\d+(?::\d+)?$/i)) {
    const parts = args.id.split(':');
    const kitsuId = parts[1];
    const episode = parts[2] !== undefined ? parseInt(parts[2], 10) : undefined;
    return episode !== undefined
        ? repository.getKitsuIdSeriesEntries(kitsuId, episode)
        : repository.getKitsuIdMovieEntries(kitsuId);
  }
  // return Promise.reject(`Unsupported series id type: ${args.id}`);
  return Promise.resolve([]);
}

async function movieRecordsHandler(args) {
  if (args.id.match(/^tt\d+$/)) {
    const parts = args.id.split(':');
    const imdbId = parts[0];
    let results = await repository.getImdbIdMovieEntries(imdbId);

    // Trigger on-demand scraping if no results found and feature is enabled
    if (ENABLE_ON_DEMAND_SCRAPING && (!results || results.length === 0)) {
      console.log(`No results found for ${imdbId}, triggering on-demand scrape...`);
      await onDemandScraper.scrapeByImdbId(imdbId, Type.MOVIE);
      // Re-query after scraping
      results = await repository.getImdbIdMovieEntries(imdbId);
    }
    results = await ensureRutracker(results, imdbId, Type.MOVIE, imdbId,
        () => repository.getImdbIdMovieEntries(imdbId));

    return results;
  } else if (args.id.match(/^kitsu:\d+(?::\d+)?$/i)) {
    return seriesRecordsHandler(args);
  }
  // return Promise.reject(`Unsupported movie id type: ${args.id}`);
  return Promise.resolve([]);
}

// Other providers already answered. Ask Rutracker too, and wait briefly so this
// response can include what was saved: Stremio caches the answer it got.
// A title with no streams at all is handled above and does not reach this.
async function ensureRutracker(results, imdbId, contentType, cacheId, requery) {
  if (!ENABLE_ON_DEMAND_SCRAPING || !results || !results.length) {
    return results;
  }
  if (results.some((row) => row.torrent && row.torrent.provider === 'Rutracker')) {
    return results;
  }
  const askedAt = rutrackerFilledAt.get(cacheId);
  if (askedAt && Date.now() - askedAt < RUTRACKER_FILL_TTL_MS) {
    return results;
  }
  rutrackerFilledAt.set(cacheId, Date.now());
  const fill = onDemandScraper.scrapeByImdbId(imdbId, contentType, ['Rutracker']);
  const finished = await Promise.race([
    fill.then(() => true, () => false),
    new Promise((resolve) => setTimeout(() => resolve(false), RUTRACKER_FILL_MS))
  ]);
  if (!finished) {
    // The scraper keeps writing after we answer, and the HTTP client reports a
    // timeout as "found nothing". Drop the cache once more has had time to
    // land, so the next fetch reads the database instead of this answer.
    fill.catch((error) => console.warn(`Rutracker fill failed for ${imdbId}:`, error.message));
    setTimeout(() => invalidateStreamCache(cacheId), 90000);
    return results;
  }
  return requery();
}

module.exports = builder.getInterface();
