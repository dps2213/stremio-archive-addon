'use strict';

const { addonBuilder } = require('stremio-addon-sdk');
const { archiveClient } = require('./archive');

/**
 * Stremio v3 Manifest Definition
 */
const manifest = {
  id: 'org.archive.stremio.addon',
  version: '1.0.0',
  name: 'Internet Archive Media & Stream',
  description: 'Stream movies, classic series, and public domain video directly from Archive.org with user authentication.',
  logo: 'https://archive.org/images/glogo.jpg',
  background: 'https://archive.org/services/img/NightOfTheLivingDeadTrailer',
  // Strict compliance with Requirement 4
  resources: [
    'catalog',
    {
      name: 'meta',
      types: ['movie', 'series', 'other'],
      idPrefixes: ['archive:']
    },
    'stream'
  ],
  types: ['movie', 'series', 'other'],
  catalogs: [
    {
      type: 'movie',
      id: 'archive_movies',
      name: 'Archive Feature Films',
      extra: [
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    },
    {
      type: 'series',
      id: 'archive_series',
      name: 'Archive Classic TV & Shows',
      extra: [
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    },
    {
      type: 'other',
      id: 'archive_other',
      name: 'Archive Video Vault',
      extra: [
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false }
      ]
    }
  ],
  behaviorHints: {
    configurable: true,
    configurationRequired: false
  }
};

const builder = new addonBuilder(manifest);

/**
 * Catalog Handler: /catalog/:type/:id/:extra?.json
 * Resolves browsing and search queries using Archive.org Advanced Search API.
 */
builder.defineCatalogHandler(async (args) => {
  const { type, id, extra = {}, config = {} } = args;
  console.log(`[Addon] Catalog request received: type=${type}, id=${id}, extra=${JSON.stringify(extra)}`);

  const skip = parseInt(extra.skip || 0, 10);
  const rows = 24;
  const page = Math.floor(skip / rows) + 1;

  let query = '';

  if (extra.search && extra.search.trim()) {
    // Search the main descriptive fields, not just the item title.
    // Archive.org stores many TV uploads under disc/file titles while
    // mentioning the programme or presenter in creator/description.
    const cleanSearch = extra.search
      .replace(/[\\\\+\\-!(){}\\[\\]^"~*?:\\\\/]/g, ' ')
      .replace(/[^\\w\\s]/gi, ' ')
      .replace(/\\s+/g, ' ')
      .trim();

    if (cleanSearch) {
      const phrase = `"${cleanSearch}"`;
      const searchableFields = [
        `title:(${phrase})`,
        `creator:(${phrase})`,
        `description:(${phrase})`,
        `identifier:(${phrase})`
      ].join(' OR ');

      // Include movies and data items; some video uploads are catalogued
      // as data. The stream handler still validates actual video files.
      query = `(${searchableFields}) AND (mediatype:movies OR mediatype:data)`;
    } else {
      query = 'mediatype:movies';
    }
  } else {
    // Catalog browsing by category
    if (type === 'movie') {
      query = 'collection:(feature_films) AND mediatype:(movies)';
    } else if (type === 'series') {
      query = 'collection:(classic_tv) AND mediatype:(movies)';
    } else {
      query = 'collection:(animationandcartoons OR SciFi_Horror OR movie_trailers) AND mediatype:(movies)';
    }
  }

  try {
    const docs = await archiveClient.search(
      query,
      {
        page,
        rows,
        sort: 'downloads desc'
      },
      config
    );

    const metas = docs.map((doc) => {
      const docTitle = doc.title || doc.identifier;
      const releaseYear = doc.year ? String(doc.year) : undefined;
      const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;

      return {
        id: `archive:${doc.identifier}`,
        type: type,
        name: docTitle,
        poster: posterUrl,
        posterShape: 'poster',
        description: doc.description || `Archive.org media: ${docTitle}`,
        releaseInfo: releaseYear
      };
    });

    console.log(`[Addon] Returning ${metas.length} catalog items for type=${type}`);
    return { metas };
  } catch (err) {
    console.error(`[Addon] Catalog error for type=${type}, id=${id}:`, err.message);
    return { metas: [] };
  }
});

/**
 * Meta Handler: /meta/:type/:id.json
 * Resolves Archive.org item metadata for titles selected from our catalogues.
 */
builder.defineMetaHandler(async (args) => {
  const { type, id, config = {} } = args;
  console.log(`[Addon] Meta request received: type=${type}, id=${id}`);

  if (!id) return { meta: null };

  // Catalogue IDs are namespaced so they do not collide with IMDb IDs.
  const identifier = id.replace(/^(archive|ia):/, '');

  try {
    const item = await archiveClient.getMetadata(identifier, config);
    if (!item || !item.metadata) return { meta: null };

    const data = item.metadata;
    const rawDescription = data.description;
    const description = Array.isArray(rawDescription)
      ? rawDescription.join('\n\n')
      : (rawDescription ? String(rawDescription) : '');

    const yearMatch = String(data.year || data.date || '').match(/\b(18|19|20)\d{2}\b/);
    const releaseInfo = yearMatch ? yearMatch[0] : undefined;
    const poster = `https://archive.org/services/img/${encodeURIComponent(identifier)}`;

    const meta = {
      id,
      type,
      name: data.title || identifier,
      poster,
      background: poster,
      posterShape: 'poster',
      description: description || `Available from the Internet Archive: ${data.title || identifier}`
    };

    if (releaseInfo) meta.releaseInfo = releaseInfo;
    if (data.creator) meta.director = Array.isArray(data.creator) ? data.creator : [String(data.creator)];
    if (data.subject) meta.genres = (Array.isArray(data.subject) ? data.subject : [data.subject])
      .map((value) => String(value).trim())
      .filter(Boolean)
      .slice(0, 20);

    return { meta };
  } catch (err) {
    console.error(`[Addon] Meta handler error for id=${id}:`, err.message);
    return { meta: null };
  }
});

/**
 * Stream Handler: /stream/:type/:id.json
 * Resolves streamable video URLs using Archive.org Metadata API with user authentication.
 */
builder.defineStreamHandler(async (args) => {
  const { type, id, config = {} } = args;
  console.log(`[Addon] Stream request received: type=${type}, id=${id}`);

  if (!id) {
    return { streams: [] };
  }

  try {
    const streams = await archiveClient.resolveStreams(type, id, config);
    console.log(`[Addon] Found ${streams.length} streams for ${id}`);
    return { streams };
  } catch (err) {
    console.error(`[Addon] Stream handler error for id=${id}:`, err.message);
    return { streams: [] };
  }
});

module.exports = {
  manifest,
  builder
};
