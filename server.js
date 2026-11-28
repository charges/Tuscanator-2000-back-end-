// server.js - Tuscanator-2000 Backend
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const axiosRetry = require('axios-retry');

const app = express();

/**
 * =========================
 * Wikipedia topic presets
 * =========================
 */
// Tuscanator-2000 — English Wikipedia topic definitions
// Category names are initial candidates; search queries provide fallback coverage.
const TOPIC_DEFINITIONS = {
  "florence-tourist-sights": {
    categories: ["Category:Tourist attractions in Florence", "Category:Squares in Florence", "Category:Gardens in Florence"],
    searches: ["Florence landmarks tourist attractions"]
  },
  "florence-restaurants": {
    categories: ["Category:Restaurants in Florence"],
    searches: ["famous historic restaurants Florence", "Florence historic cafes restaurants"]
  },
  "florence-markets": {
    categories: ["Category:Markets in Florence"],
    searches: ["Florence market Mercato Centrale San Lorenzo Sant Ambrogio"]
  },
  "florence-churches": {
    categories: ["Category:Churches in Florence", "Category:Basilicas in Florence"],
    searches: ["famous churches cathedrals Florence"]
  },
  "florence-museums-monuments": {
    categories: ["Category:Museums in Florence", "Category:Monuments and memorials in Florence"],
    searches: ["Florence museums monuments"]
  },
  "florence-historical-figures": {
    categories: ["Category:People from Florence"],
    searches: ["Florence historical figures Medici"]
  },
  "florence-history": {
    categories: ["Category:History of Florence", "Category:Republic of Florence"],
    searches: ["history of Florence republic Renaissance"]
  },
  "florence-buildings": {
    categories: ["Category:Buildings and structures in Florence", "Category:Palaces in Florence"],
    searches: ["historic buildings palaces Florence"]
  },
  "florence-artworks": {
    categories: ["Category:Paintings in Florence", "Category:Sculptures in Florence", "Category:Art in Florence"],
    searches: ["famous artworks in Florence Uffizi Accademia"]
  },
  "florence-renaissance-artists": {
    categories: ["Category:Artists from Florence", "Category:Painters from Florence", "Category:Sculptors from Florence"],
    searches: ["Florentine Renaissance artists painters sculptors"]
  },
  "tuscany-tourist-sights": {
    categories: ["Category:Tourist attractions in Tuscany", "Category:World Heritage Sites in Tuscany"],
    searches: ["Tuscany tourist attractions historic towns"]
  },
  "tuscany-restaurants": {
    categories: ["Category:Restaurants in Tuscany"],
    searches: ["historic famous restaurants Tuscany"]
  },
  "tuscany-markets": {
    categories: ["Category:Markets in Tuscany"],
    searches: ["open air markets Tuscany Italy"]
  },
  "tuscany-churches": {
    categories: ["Category:Churches in Tuscany", "Category:Cathedrals in Tuscany", "Category:Abbeys in Tuscany"],
    searches: ["historic churches abbeys Tuscany"]
  },
  "tuscany-museums-monuments": {
    categories: ["Category:Museums in Tuscany", "Category:Monuments and memorials in Tuscany"],
    searches: ["museums monuments Tuscany Italy"]
  },
  "tuscany-historical-figures": {
    categories: ["Category:People from Tuscany"],
    searches: ["historical figures from Tuscany"]
  },
  "tuscany-history": {
    categories: ["Category:History of Tuscany", "Category:Grand Duchy of Tuscany"],
    searches: ["history of Tuscany Etruscans medieval"]
  },
  "tuscany-buildings": {
    categories: ["Category:Buildings and structures in Tuscany", "Category:Villas in Tuscany", "Category:Castles in Tuscany"],
    searches: ["historic buildings villas castles Tuscany"]
  },
  "tuscany-artworks": {
    categories: ["Category:Paintings in Tuscany", "Category:Sculptures in Tuscany", "Category:Art in Tuscany"],
    searches: ["famous works of art Tuscany Italy"]
  },
};

const WIKI_CATEGORY_TOPICS = Object.fromEntries(
  Object.entries(TOPIC_DEFINITIONS).map(([key, value]) => [key, value.categories])
);
const WIKI_TOPICS = Object.fromEntries(
  Object.entries(TOPIC_DEFINITIONS).map(([key, value]) => [key, value.searches])
);

/**
 * =========================
 * Crash logging
 * =========================
 */
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception:', err);
});
process.on('unhandledRejection', (reason, p) => {
  console.error('[FATAL] Unhandled Rejection at:', p, 'reason:', reason);
});

const PORT = process.env.PORT || 3000;

/**
 * =========================
 * Axios retry/backoff
 * =========================
 */
axiosRetry(axios, {
  retries: 3,
  retryDelay: (retryCount, error) => {
    const retryAfter = Number(error?.response?.headers?.['retry-after']);
    if (!Number.isNaN(retryAfter)) return retryAfter * 1000;
    return Math.min(1000 * 2 ** (retryCount - 1), 8000); // 1s,2s,4s, cap 8s
  },
  retryCondition: (error) => {
    if (error.code === 'ECONNABORTED') return true;
    const s = error?.response?.status;
    return s === 429 || s === 503 || s === 502 || s === 504;
  },
});

/**
 * =========================
 * Middleware
 * =========================
 */
app.use(cors()); // consider: cors({ origin: ['https://charges.github.io', 'http://localhost:8080'] })
app.use(express.json());

/**
 * =========================
 * In-memory cache
 * =========================
 */
let articleCache = [];
let lastRefresh = 0;
const CACHE_DURATION = 3600000; // 1 hour

/**
 * =========================
 * Tiny concurrency limiter
 * =========================
 */
async function mapWithLimit(items, limit, mapper) {
  const results = [];
  let i = 0;
  const workers = Array.from({ length: Math.max(1, limit) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try {
        results[idx] = await mapper(items[idx], idx);
      } catch (e) {
        results[idx] = null;
      }
    }
  });
  await Promise.all(workers);
  return results.filter(Boolean);
}

/**
 * =========================
 * Wikipedia fetchers
 * =========================
 */
function categorizeArticle(title, text) {
  const content = (title + ' ' + text).toLowerCase();

  if (content.match(/\bancient\b|\begypt\b|\begyptian\b|\bgreek\b|\bmesopotamia\b|\bbc\b|\bbce\b|\broman republic\b|\broman empire\b/)) {
    return 'ancient';
  }

  if (content.match(/medieval|middle ages|feudal|crusade|viking/)) return 'medieval';
  if (content.match(/renaissance|reformation|enlightenment|1400|1500|1600|1700/)) return 'early-modern';
  if (content.match(/industrial|revolution|1800|1900|20th century|war|modern/)) return 'modern';
  if (content.match(/technology|invention|computer|press|printing/)) return 'technology';

  return 'ancient';
}

async function fetchWikipediaArticles(count = 6, concurrency = 4) {
  const requests = Array.from({ length: count }, () => ({
    url: 'https://en.wikipedia.org/api/rest_v1/page/random/summary'
  }));

  const responses = await mapWithLimit(requests, concurrency, async (r) => {
    const resp = await axios.get(r.url, {
      timeout: 5000,
      headers: { 'User-Agent': 'HumanitiesFeed/1.0 (contact: you@example.com)' }
    });
    const d = resp.data;
    if (!d?.extract) return null;
    return {
      id: `wiki-${d.pageid || encodeURIComponent(d.title)}`,
      title: d.title,
      extract: d.extract,
      thumbnail: d.thumbnail?.source || d.originalimage?.source || null,
      url: d.content_urls?.desktop?.page,
      type: d.description || 'Article',
      readTime: Math.max(1, Math.ceil((d.extract.split(' ').length || 120) / 200)),
      category: categorizeArticle(d.title, d.extract),
      source: 'Wikipedia'
    };
  });

  return responses;
}

async function wikiSearchTitles(srsearch, limit = 50) {
  const resp = await axios.get('https://en.wikipedia.org/w/api.php', {
    timeout: 8000,
    headers: { 'User-Agent': 'HumanitiesFeed/1.0 (contact: you@example.com)' },
    params: {
      action: 'query',
      list: 'search',
      srsearch,
      srlimit: Math.min(limit, 50),
      srnamespace: 0,
      format: 'json'
    }
  });
  const hits = resp?.data?.query?.search || [];
  return hits
    .map(h => h.title)
    .filter(t => !t.toLowerCase().includes('(disambiguation)'))
    .filter(t => !t.startsWith('Category:'));
}

async function wikiSummariesForTitles(titles, concurrency = 4) {
  const safeTitles = (titles || []).filter(t => t && !t.startsWith('Category:'));
  const requests = safeTitles.map(title => ({
    url: `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`
  }));

  const results = await mapWithLimit(requests, concurrency, async (r) => {
    const resp = await axios.get(r.url, {
      timeout: 6000,
      headers: { 'User-Agent': 'HumanitiesFeed/1.0 (contact: you@example.com)' }
    });
    const d = resp.data;
    if (!d?.title) return null;

    return {
      id: `wiki-${d.pageid || encodeURIComponent(d.title)}`,
      title: d.title,
      extract: d.extract || '',
      thumbnail: d.thumbnail?.source || d.originalimage?.source || null,
      url: d.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(d.title)}`,
      type: d.description || 'Article',
      readTime: Math.max(1, Math.ceil(((d.extract || '').split(' ').length || 120) / 200)),
      category: categorizeArticle(d.title, d.extract || ''),
      source: 'Wikipedia'
    };
  });

  return results.filter(Boolean);
}

async function getCategoryMembers(cmtitle, cmtype = 'page|subcat', cmlimit = 200, cmcontinue) {
  const resp = await axios.get('https://en.wikipedia.org/w/api.php', {
    timeout: 10000,
    headers: { 'User-Agent': 'HumanitiesFeed/1.0 (contact: you@example.com)' },
    params: {
      action: 'query',
      list: 'categorymembers',
      cmtitle,
      cmtype,
      cmlimit: Math.min(cmlimit, 500),
      continue: '',
      cmcontinue,
      format: 'json'
    }
  });
  return resp.data;
}

async function crawlCategories(seedCategories, { maxDepth = 1, maxPages = 400 } = {}) {
  const seenCats = new Set();
  const pages = new Set();
  let queue = seedCategories.slice().map(c => ({ title: c, depth: 0 }));

  while (queue.length > 0 && pages.size < maxPages) {
    const { title, depth } = queue.shift();
    if (seenCats.has(title)) continue;
    seenCats.add(title);

    let cmcontinue;
    do {
      const data = await getCategoryMembers(title, 'page|subcat', 200, cmcontinue);
      const members = data?.query?.categorymembers || [];
      for (const m of members) {
        if (m.ns === 14) {
          if (depth < maxDepth) {
            queue.push({ title: `Category:${m.title.replace(/^Category:/, '')}`, depth: depth + 1 });
          }
        } else {
          pages.add(m.title);
          if (pages.size >= maxPages) break;
        }
      }
      cmcontinue = data?.continue?.cmcontinue;
    } while (cmcontinue && pages.size < maxPages);
  }

  return Array.from(pages);
}

// Geographic checks apply to both category results and keyword-search results.
// A category's name alone is not evidence that all its subcategory members are local.
const TUSCAN_PLACES = /\b(?:tuscany|tuscan|florence|florentine|firenze|siena|pisa|lucca|arezzo|pistoia|prato|livorno|grosseto|massa(?:-carrara)?|carrara|san gimignano|volterra|cortona|montepulciano|montalcino|chianti|val d.orcia|elba|fiesole|empoli|pienza|viareggio|monteriggioni|montecatini|vinci|pontedera|certaldo|colle di val d.elsa)\b/i;
const FLORENCE_PLACES = /\b(?:florence|florentine|firenze|fiesole)\b/i;
const PLACE_CATEGORIES = /\b(?:florence|florentine|firenze|tuscany|tuscan|siena|pisa|lucca|arezzo|pistoia|prato|livorno|grosseto|massa|carrara|san gimignano|volterra|cortona|montepulciano|montalcino|chianti|val d.orcia|elba|fiesole|empoli|pienza|viareggio|vinci)\b/i;
const NON_ARTICLES = /^(?:list of|lists of|outline of|index of|timeline of television|category:)/i;

async function wikiCategoriesForTitles(titles) {
  const result = new Map();
  for (let i = 0; i < titles.length; i += 40) {
    const batch = titles.slice(i, i + 40);
    try {
      let cont = {};
      do {
        const response = await axios.get('https://en.wikipedia.org/w/api.php', {
          timeout: 10000,
          headers: { 'User-Agent': 'Tuscanator2000/1.0 (Wikipedia topic filtering)' },
          params: { action: 'query', prop: 'categories', titles: batch.join('|'),
            cllimit: 'max', format: 'json', ...cont }
        });
        for (const page of Object.values(response.data?.query?.pages || {})) {
          const existing = result.get(page.title) || [];
          result.set(page.title, existing.concat((page.categories || []).map(c => c.title.replace(/^Category:/, ''))));
        }
        cont = response.data?.continue || null;
      } while (cont);
    } catch (err) {
      console.warn('[WIKI] Category metadata unavailable:', err.message);
    }
  }
  return result;
}

function relevantToTopic(article, topicKey, categories = []) {
  if (!article?.title || NON_ARTICLES.test(article.title)) return false;
  const isFlorence = topicKey.startsWith('florence-');
  const geo = isFlorence ? FLORENCE_PLACES : TUSCAN_PLACES;
  const lead = `${article.title} ${article.extract || ''}`.slice(0, 700);
  const localCategory = categories.some(c => geo.test(c));
  const localLead = geo.test(lead);
  // A stray mention in a long article is not enough. The subject must be
  // geographically classified, or the introductory summary must establish the connection.
  if (!localCategory && !localLead) return false;

  const section = topicKey.replace(/^florence-|^tuscany-/, '');
  const type = `${article.title} ${article.type || ''} ${article.extract || ''} ${categories.join(' ')}`;
  const tests = {
    restaurants: /\b(?:restaurant|trattoria|osteria|ristorante|cafe|café|coffeehouse|dining|eatery)\b/i,
    markets: /\b(?:market|mercato|bazaar)\b/i,
    churches: /\b(?:church|cathedral|basilica|abbey|monastery|chapel|duomo|convent)\b/i,
    'museums-monuments': /\b(?:museum|gallery|monument|memorial|statue|sculpture|collection)\b/i,
    buildings: /\b(?:building|palace|palazzo|villa|castle|fortress|tower|architecture|residence|loggia)\b/i,
    artworks: /\b(?:painting|sculpture|fresco|artwork|altarpiece|masterpiece|statue|art collection)\b/i,
    'renaissance-artists': /\b(?:artist|painter|sculptor|architect|renaissance)\b/i,
    'historical-figures': /\b(?:person|people|born|politician|ruler|artist|writer|poet|duke|medici|historian|humanist|scientist|philosopher)\b/i,
    history: /\b(?:history|historical|medieval|renaissance|republic|duchy|war|century|etruscan|medici|dynasty|rule|kingdom)\b/i,
    'tourist-sights': /\b(?:attraction|landmark|historic|square|piazza|garden|park|palace|museum|church|cathedral|tower|bridge|site|heritage|castle|villa|monument|town|village|city)\b/i
  };
  if (tests[section] && !tests[section].test(type)) return false;
  // Renaissance artists should actually have a Renaissance association.
  if (section === 'renaissance-artists' && !/\b(?:renaissance|15th century|16th century|quattrocento|cinquecento|14\d\d|15\d\d)\b/i.test(type)) return false;
  return true;
}

async function selectRelevantArticles(titles, topicKey, count, origins, debug = false) {
  const unique = [...new Set(titles)].filter(t => !NON_ARTICLES.test(t));
  const selected = [];
  const rejected = [];
  // Fetch more candidates than the desired output count: filtering is applied
  // BEFORE selecting articles, never after selecting just six random titles.
  for (let offset = 0; offset < unique.length && selected.length < count && offset < 90; offset += 18) {
    const batch = unique.slice(offset, offset + 18);
    const [cards, categoryMap] = await Promise.all([
      wikiSummariesForTitles(batch, 5), wikiCategoriesForTitles(batch)
    ]);
    for (const card of cards) {
      const cats = categoryMap.get(card.title) || [];
      if (relevantToTopic(card, topicKey, cats)) {
        if (debug) card.matchInfo = { origin: origins.get(card.title) || "unknown", categories: cats.filter(c => PLACE_CATEGORIES.test(c)).slice(0, 8) };
        selected.push(card);
      } else if (debug) {
        rejected.push({ title: card.title, origin: origins.get(card.title) || "unknown" });
      }
      if (selected.length >= count) break;
    }
  }
  if (debug) console.log(`[FILTER] ${topicKey}: accepted ${selected.length}; rejected sample:`, rejected.slice(0, 12));
  return selected;
}

async function fetchWikipediaByTopic(topicKey, count = 6, debug = false) {
  const definition = TOPIC_DEFINITIONS[topicKey];
  if (!definition) return [];
  const candidates = [];
  const origins = new Map();
  // Category crawling is limited to direct members. Subcategory traversal can
  // silently expand into other countries or unrelated subject areas.
  for (const cat of definition.categories) {
    try {
      const titles = await crawlCategories([cat], { maxDepth: 0, maxPages: 160 });
      for (const title of titles) { candidates.push(title); if (!origins.has(title)) origins.set(title, cat); }
    } catch (err) {
      console.warn('[WIKI] Category failed:', cat, err.message);
    }
  }
  // Search queries are supplementary, not an unrestricted fallback.
  for (const query of definition.searches) {
    try {
      for (const title of await wikiSearchTitles(query, 35)) { candidates.push(title); if (!origins.has(title)) origins.set(title, `search: ${query}`); }
    } catch (err) {
      console.warn('[WIKI] Search failed:', query, err.message);
    }
  }
  const unique = [...new Set(candidates)];
  // Shuffle so refreshes can surface different articles.
  for (let i = unique.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [unique[i], unique[j]] = [unique[j], unique[i]];
  }
  const articles = await selectRelevantArticles(unique, topicKey, count, origins, debug);
  console.log(`[WIKI] ${topicKey}: ${unique.length} candidates, ${articles.length} accepted`);
  return articles;
}

/**
 * =========================
 * Main collector
 * =========================
 */
async function fetchAllArticles(topicKey, debug = false) {
  const label = topicKey ? `(topic=${topicKey})` : '(all wiki topics)';
  console.log('Fetching fresh articles...', label);

  let wikiPromise;
  if (!topicKey) {
    const topicKeys = Object.keys(WIKI_CATEGORY_TOPICS);
    const PER_TOPIC = 2;
    wikiPromise = Promise.all(topicKeys.map(k => fetchWikipediaByTopic(k, PER_TOPIC, debug).catch(err => { console.warn(`[WIKI] ${k}:`, err.message); return []; })))
      .then(arrays => arrays.flat());
  } else {
    wikiPromise = fetchWikipediaByTopic(topicKey, 6, debug);
  }

  const wikiArticles = await wikiPromise;
  return [...wikiArticles];
}

/**
 * =========================
 * Routes
 * =========================
 */

// --- Wikipedia articles (no sonnet endpoint) ---
app.get('/api/articles', async (req, res) => {
  try {
    const now = Date.now();
    const force = String(req.query.force || '').toLowerCase();
    const bypass = force === '1' || force === 'true';
    const topicKey = String(req.query.topic || '').toLowerCase();

    // ✅ Reject unknown topic keys
    if (topicKey && !WIKI_CATEGORY_TOPICS[topicKey] && !WIKI_TOPICS[topicKey]) {
      return res.status(400).json({
        error: `Unknown topic: ${topicKey}`,
        knownTopics: Object.keys(WIKI_CATEGORY_TOPICS)
      });
    }

    if (!bypass && String(req.query.debug || "") !== "1" && !topicKey && articleCache.length > 0 && (now - lastRefresh) < CACHE_DURATION) {
      console.log('Returning cached articles');
      return res.json({ articles: articleCache, cached: true });
    }

    const debug = String(req.query.debug || "") === "1";
    const articles = await fetchAllArticles(topicKey || undefined, debug);

    if (!topicKey) {
      articleCache = articles;
      lastRefresh = now;
    }

    res.json({ articles, cached: false, topic: topicKey || null });
  } catch (error) {
    console.error('Error fetching articles:', error);
    res.status(500).json({ error: 'Failed to fetch articles' });
  }
});

// --- health & root ---
app.get('/health', (req, res) => {
  const lastRefreshIso = lastRefresh ? new Date(lastRefresh).toISOString() : null;

  res.json({
    status: 'ok',
    cacheSize: articleCache.length,
    lastRefresh,
    lastRefreshIso,
    build: process.env.BUILD_ID || null
  });
});

// --- List available topic keys (for UI + debugging) ---
app.get('/api/topics', (req, res) => {
  const keys = Array.from(
    new Set([
      ...Object.keys(WIKI_CATEGORY_TOPICS || {}),
      ...Object.keys(WIKI_TOPICS || {})
    ])
  ).sort();

  res.json({
    topics: keys.map(k => ({
      key: k,
      seedCategories: WIKI_CATEGORY_TOPICS?.[k] || [],
      deepcatQueries: WIKI_TOPICS?.[k] || []
    }))
  });
});

/**
 * =========================
 * Start server
 * =========================
 */
console.log(`[BOOT] Starting Tuscanator-2000 API... (node ${process.version})`);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[BOOT] Listening on 0.0.0.0:${PORT}`);
  if (String(process.env.PREFETCH_ON_START).toLowerCase() === 'true') {
    console.log('[BOOT] Prefetching initial articles...');
    fetchAllArticles()
      .then(articles => {
        articleCache = articles;
        lastRefresh = Date.now();
        console.log(`[BOOT] Prefetch loaded ${articles.length} articles`);
      })
      .catch(err => {
        console.error('[BOOT] Prefetch failed:', err?.message || err);
      });
  } else {
    console.log('[BOOT] Skipping prefetch (PREFETCH_ON_START not true)');
  }
});
