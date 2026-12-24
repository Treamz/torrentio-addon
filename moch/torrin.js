const axios = require('axios');
const { Type } = require('../lib/types');
const { isVideo, isArchive } = require('../lib/extension');
const { delay } = require('../lib/promises');
const StaticResponse = require('./static');
const { getMagnetLink } = require('../lib/magnetHelper');
const { chunkArray, BadTokenError, sameFilename } = require('./mochHelper');

// Torrin (torrin.app) speaks RealDebrid's API under /rest/1.0, with one
// difference that matters here: instantAvailability still works, so cached
// torrents are marked [TR+] and the rest get download links. Its file ids
// are not guaranteed to be the torrent's own indices (it selects the video
// files itself), so a file is matched by name first.
const BASE_URL = (process.env.TORRIN_URL || 'https://api.torrin.app').replace(/\/+$/, '');
const KEY = 'torrin';
// Hashes travel in the url path, 40 chars each.
const AVAILABILITY_CHUNK = 50;
const CACHED_TTL_MS = 60 * 60 * 1000;
const UNCACHED_TTL_MS = 10 * 60 * 1000;
const availabilityCache = new Map();

function client(apiKey) {
  const http = axios.create({
    baseURL: `${BASE_URL}/rest/1.0`,
    timeout: 30000,
    headers: { authorization: `Bearer ${apiKey}`, 'user-agent': 'torrentio-treamz' }
  });
  const form = (data) => new URLSearchParams(data).toString();
  const formHeaders = { 'content-type': 'application/x-www-form-urlencoded' };
  const call = (request) => request.then((response) => response.data).catch((error) => {
    const body = error.response && error.response.data;
    return Promise.reject({
      status: error.response && error.response.status,
      code: body && body.error_code,
      message: (body && body.error) || error.message
    });
  });
  return {
    availability: (hashes) => call(http.get(`/torrents/instantAvailability/${hashes.join('/')}`)),
    list: () => call(http.get('/torrents')),
    info: (id) => call(http.get(`/torrents/info/${encodeURIComponent(id)}`)),
    addMagnet: (magnet) => call(http.post('/torrents/addMagnet', form({ magnet }), { headers: formHeaders })),
    unrestrict: (link) => call(http.post('/unrestrict/link', form({ link }), { headers: formHeaders }))
  };
}

async function getCachedStreams(streams, apiKey) {
  const hashes = [...new Set(streams.map((stream) => stream.infoHash).filter(Boolean))];
  const cached = await getAvailability(hashes, apiKey);
  return streams.reduce((mochStreams, stream) => {
    mochStreams[stream.infoHash] = {
      url: `${apiKey}/${stream.infoHash}/null/${stream.fileIdx}`,
      cached: cached.has(stream.infoHash)
    };
    return mochStreams;
  }, {});
}

async function getAvailability(hashes, apiKey) {
  const now = Date.now();
  const cached = new Set();
  const missing = [];
  hashes.forEach((hash) => {
    const known = availabilityCache.get(`${apiKey}|${hash}`);
    if (known && known.expires > now) {
      if (known.cached) {
        cached.add(hash);
      }
    } else {
      missing.push(hash);
    }
  });
  if (!missing.length) {
    return cached;
  }
  const torrin = client(apiKey);
  await Promise.all(chunkArray(missing, AVAILABILITY_CHUNK).map((batch) => torrin.availability(batch)
      .then((response) => batch.forEach((hash) => {
        const entry = response && (response[hash] || response[hash.toUpperCase()]);
        // Every hash gets a key; only a non-empty `rd` array means cached.
        const isCached = !!(entry && Array.isArray(entry.rd) && entry.rd.length);
        remember(apiKey, hash, isCached);
        if (isCached) {
          cached.add(hash);
        }
      }))))
      .catch((error) => {
        if (isBadToken(error)) {
          return Promise.reject(BadTokenError);
        }
        // Not knowing is not "uncached forever": nothing is remembered, and
        // the streams fall back to download links for this answer.
        console.warn(`Failed Torrin availability [${missing[0]}]:`, error.message);
      });
  return cached;
}

function remember(apiKey, hash, isCached) {
  if (availabilityCache.size > 50000) {
    availabilityCache.clear();
  }
  const ttl = isCached ? CACHED_TTL_MS : UNCACHED_TTL_MS;
  availabilityCache.set(`${apiKey}|${hash}`, { cached: isCached, expires: Date.now() + ttl });
}

async function getCatalog(apiKey, offset) {
  if (offset > 0) {
    return [];
  }
  const torrents = await client(apiKey).list();
  return (Array.isArray(torrents) ? torrents : [])
      .filter((torrent) => torrent && statusReady(torrent.status))
      .map((torrent) => ({
        id: `${KEY}:${torrent.id}`,
        type: Type.OTHER,
        name: torrent.filename
      }));
}

async function getItemMeta(itemId, apiKey) {
  const torrent = await client(apiKey).info(itemId);
  return {
    id: `${KEY}:${torrent.id}`,
    type: Type.OTHER,
    name: torrent.filename,
    videos: (torrent.files || [])
        .filter((file) => file.selected)
        .filter((file) => isVideo(file.path))
        .map((file, index) => ({
          id: `${KEY}:${torrent.id}:${file.id}`,
          title: file.path,
          released: new Date(new Date(torrent.added).getTime() - index).toISOString(),
          streams: [{ url: `${apiKey}/${torrent.hash.toLowerCase()}/null/${file.id - 1}/${encodeURIComponent(fileName(file.path))}` }]
        }))
  };
}

async function resolve({ apiKey, infoHash, fileIndex, filename }) {
  console.log(`Unrestricting Torrin ${infoHash} [${fileIndex}]`);
  const torrin = client(apiKey);
  try {
    const torrent = await openTorrent(torrin, await findOrAddTorrent(torrin, infoHash));
    if (!torrent) {
      return StaticResponse.FAILED_OPENING;
    }
    if (statusReady(torrent.status)) {
      return unrestrictFile(torrin, torrent, fileIndex, filename);
    }
    if (statusDownloading(torrent.status) || statusOpening(torrent.status)) {
      console.log(`Downloading to Torrin ${infoHash} [${fileIndex}]...`);
      return StaticResponse.DOWNLOADING;
    }
    console.log(`Torrin failed ${infoHash} [${fileIndex}]: ${torrent.status}`);
    return StaticResponse.FAILED_DOWNLOAD;
  } catch (error) {
    if (isBadToken(error) || error.status === 403) {
      // 403 is a paused or expired subscription.
      console.log(`Access denied to Torrin ${infoHash} [${fileIndex}]: ${error.message}`);
      return StaticResponse.FAILED_ACCESS;
    }
    if (error.status === 503 || error.status === 429) {
      console.log(`Torrin slot limit for ${infoHash}: ${error.message}`);
      return StaticResponse.LIMITS_EXCEEDED;
    }
    return Promise.reject(`Failed Torrin resolving ${infoHash}: ${JSON.stringify(error)}`);
  }
}

async function findOrAddTorrent(torrin, infoHash) {
  const torrents = await torrin.list().catch(() => []);
  const existing = (Array.isArray(torrents) ? torrents : [])
      .find((torrent) => torrent.hash && torrent.hash.toLowerCase() === infoHash && !statusError(torrent.status));
  if (existing) {
    return existing.id;
  }
  const added = await torrin.addMagnet(await getMagnetLink(infoHash));
  return added.id;
}

// A cached add comes back "downloaded" right away; a fresh one sits in
// magnet_conversion for a moment before it reports progress.
async function openTorrent(torrin, torrentId, attempt = 0) {
  const torrent = await torrin.info(torrentId);
  if (torrent && statusOpening(torrent.status) && attempt < 5) {
    await delay(2000);
    return openTorrent(torrin, torrentId, attempt + 1);
  }
  return torrent;
}

async function unrestrictFile(torrin, torrent, fileIndex, filename) {
  const selected = (torrent.files || []).filter((file) => file.selected);
  const videos = selected.filter((file) => isVideo(file.path));
  const wanted = filename && decodeName(filename);
  const target = (wanted && videos.find((file) => sameFilename(fileName(file.path), wanted)))
      || (Number.isInteger(fileIndex) && selected.find((file) => file.id === fileIndex + 1))
      || [...(videos.length ? videos : selected)].sort((a, b) => b.bytes - a.bytes)[0];
  const links = torrent.links || [];
  const link = links.length === 1 ? links[0] : links[selected.indexOf(target)];
  if (!link) {
    return Promise.reject(`No Torrin link for ${torrent.hash} [${fileIndex}]`);
  }
  const response = await torrin.unrestrict(link);
  if (isArchive(response.download)) {
    return StaticResponse.FAILED_RAR;
  }
  console.log(`Unrestricted Torrin ${torrent.hash} [${fileIndex}] to ${response.download}`);
  return response.download;
}

function fileName(path) {
  return String(path || '').split('/').pop();
}

function decodeName(name) {
  try {
    return decodeURIComponent(name);
  } catch (e) {
    return name;
  }
}

function isBadToken(error) {
  return error && (error.code === 8 || error.status === 401);
}

function statusError(status) {
  return ['error', 'magnet_error', 'dead', 'virus'].includes(status);
}

function statusOpening(status) {
  return ['magnet_conversion', 'waiting_files_selection'].includes(status);
}

function statusDownloading(status) {
  return ['downloading', 'uploading', 'queued', 'compressing'].includes(status);
}

function statusReady(status) {
  return status === 'downloaded';
}

module.exports = { getCachedStreams, resolve, getCatalog, getItemMeta };
