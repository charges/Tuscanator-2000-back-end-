// server.js - Tuscanator-2000 Backend
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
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
    categories: ["Category:People from Florence", "Category:History of Florence"],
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
    categories: ["Category:Artists from Florence", "Category:Italian Renaissance painters", "Category:Italian Renaissance sculptors"],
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
    categories: ["Category:People from Tuscany", "Category:History of Tuscany"],
    searches: ["historical figures from Tuscany"]
  },
  "tuscany-history": {
    categories: ["Category:History of Tuscany", "Category:Grand Duchy of Tuscany", "Category:Etruscan civilization"],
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

async function fetchWikipediaByCategoryTopic(topicKey, count = 6) {
  const seedCats = WIKI_CATEGORY_TOPICS[topicKey];
  if (!seedCats) return null;

  const titles = await crawlCategories(seedCats, { maxDepth: 1, maxPages: 500 });
  if (!titles.length) return [];

  const pool = titles.slice();
  const sample = [];
  for (let i = 0; i < Math.min(count, pool.length); i++) {
    const idx = Math.floor(Math.random() * pool.length);
    sample.push(pool.splice(idx, 1)[0]);
  }
  return wikiSummariesForTitles(sample);
}

async function fetchWikipediaByTopic(topicKey, count = 6) {
  // Prefer category crawl
  try {
    const catResult = await fetchWikipediaByCategoryTopic(topicKey, count);
    if (Array.isArray(catResult) && catResult.length) return catResult;
  } catch (e) {
    console.error('Category crawl failed:', e?.message || e);
  }

  // Fallback: deepcat search
  const queries = WIKI_TOPICS[topicKey];
  if (queries && queries.length) {
    let pool = new Set();
    for (const q of queries) {
      try {
        const titles = await wikiSearchTitles(q, 50);
        titles.forEach(t => pool.add(t));
        if (pool.size > 300) break;
      } catch (e) {
        console.error('wikiSearchTitles error for', q, e.message);
      }
    }
    const list = Array.from(pool);
    if (list.length) {
      const sample = [];
      for (let i = 0; i < Math.min(count, list.length); i++) {
        const idx = Math.floor(Math.random() * list.length);
        sample.push(list.splice(idx, 1)[0]);
      }
      return wikiSummariesForTitles(sample);
    }
  }

  const isKnownTopic =
    Boolean(WIKI_CATEGORY_TOPICS?.[topicKey]) || Boolean(WIKI_TOPICS?.[topicKey]);

  if (isKnownTopic) {
    console.warn('No titles found for known topic', topicKey, '—returning empty');
    return [];
  }

  console.warn('No titles found for topic', topicKey, '—falling back to random');
  return fetchWikipediaArticles(count);
}

/**
 * =========================
 * SEP helpers
 * =========================
 */
async function sepListAllEntries() {
  const url = 'https://plato.stanford.edu/contents.html';
  const resp = await axios.get(url, {
    timeout: 10000,
    headers: { 'User-Agent': 'HumanitiesFeed/1.0 (contact: you@example.com)' }
  });
  const $ = cheerio.load(resp.data);

  const entries = [];
  $('a').each((_, a) => {
    const href = $(a).attr('href') || '';
    const text = $(a).text().trim();

    if ((href.startsWith('/entries/') || href.startsWith('entries/')) && text) {
      const absolute = new URL(href, 'https://plato.stanford.edu').toString();
      entries.push({ title: text, url: absolute });
    }
  });

  const seen = new Set();
  return entries.filter(e => {
    if (seen.has(e.url)) return false;
    seen.add(e.url);
    return true;
  });
}

async function sepFetchArticleCard(entryUrl) {
  const resp = await axios.get(entryUrl, {
    timeout: 10000,
    headers: { 'User-Agent': 'HumanitiesFeed/1.0 (contact: you@example.com)' }
  });
  const $ = cheerio.load(resp.data);

  const title =
    $('#aueditable h1').first().text().trim() ||
    $('h1').first().text().trim() ||
    'Stanford Encyclopedia Entry';

  const paras = $('#aueditable p')
    .slice(0, 3)
    .map((i, el) => $(el).text().trim())
    .get();

  const extract = (paras.join(' ') || '').substring(0, 600) + (paras.length ? '…' : '');

  return {
    id: `stanford-${encodeURIComponent(entryUrl)}`,
    title,
    extract,
    thumbnail: 'https://images.unsplash.com/photo-1481627834876-b7833e8f5570?w=400&h=300&fit=crop',
    url: entryUrl,
    type: 'Philosophy',
    readTime: Math.max(3, Math.ceil((extract.split(' ').length || 400) / 200)),
    category: 'early-modern',
    source: 'Stanford Encyclopedia'
  };
}

async function fetchStanfordArticles(count = 3) {
  try {
    const all = await sepListAllEntries();
    if (!all.length) {
      console.warn('[SEP] No entries found on contents page');
      return [];
    }

    const pool = all.slice();
    const chosen = [];
    for (let i = 0; i < Math.min(count, pool.length); i++) {
      const idx = Math.floor(Math.random() * pool.length);
      chosen.push(pool.splice(idx, 1)[0]);
    }

    const cards = await mapWithLimit(chosen, 3, async (entry) => {
      try {
        return await sepFetchArticleCard(entry.url);
      } catch (err) {
        console.error('[SEP] fetch error for', entry.url, err.message);
        return null;
      }
    });

    return cards.filter(Boolean);
  } catch (err) {
    console.error('[SEP] Failed to fetch random entries:', err.message);
    return [];
  }
}

/**
 * =========================
 * Smithsonian
 * =========================
 */
const SMITHSONIAN_CATEGORY_URLS = [
  'https://www.smithsonianmag.com/category/archaeology/',
  'https://www.smithsonianmag.com/category/us-history/',
  'https://www.smithsonianmag.com/category/world-history/',
  'https://www.smithsonianmag.com/category/arts-culture/',
  'https://www.smithsonianmag.com/category/history/'
];

let smithsonianDebug = [];

async function smithsonianListHistoryArticles() {
  const results = [];
  smithsonianDebug = [];

  for (const url of SMITHSONIAN_CATEGORY_URLS) {
    try {
      const resp = await axios.get(url, {
        timeout: 10000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
            '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept':
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9'
        }
      });

      const html = resp.data || '';
      const $ = cheerio.load(html);

      const itemsForUrl = [];

      $('h2 a, h3 a').each((_, el) => {
        const title = $(el).text().trim();
        let href = $(el).attr('href') || '';
        if (!title || !href) return;

        const fullUrl = new URL(href, url).toString();
        if (fullUrl.includes('/category/') || fullUrl.includes('/tag/')) return;

        const summary =
          $(el).closest('h2, h3').next('p').text().trim() ||
          $(el).parent().next('p').text().trim();

        itemsForUrl.push({
          title,
          url: fullUrl,
          summary,
          thumbnail: null
        });
      });

      smithsonianDebug.push({
        url,
        ok: true,
        status: resp.status,
        length: html.length,
        itemsFound: itemsForUrl.length
      });

      console.log(`[Smithsonian] ${url} -> status ${resp.status}, itemsFound=${itemsForUrl.length}`);
      results.push(...itemsForUrl);
    } catch (err) {
      const msg = err.message || String(err);
      smithsonianDebug.push({ url, ok: false, error: msg });
      console.error(`[Smithsonian] Error fetching ${url}:`, msg);
    }
  }

  const seen = new Set();
  const deduped = results.filter(item => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });

  console.log(`[Smithsonian] Total parsed items across categories: ${deduped.length}`);
  return deduped;
}

async function fetchSmithsonianArticles(count = 2) {
  try {
    const all = await smithsonianListHistoryArticles();
    if (!all.length) {
      console.warn('[Smithsonian] No articles parsed from any category');
      return [];
    }

    const pool = all.slice();
    const chosen = [];
    for (let i = 0; i < Math.min(count, pool.length); i++) {
      const idx = Math.floor(Math.random() * pool.length);
      chosen.push(pool.splice(idx, 1)[0]);
    }

    return chosen.map((item, idx) => ({
      id: `smith-${idx}-${encodeURIComponent(item.url)}`,
      title: item.title,
      extract: item.summary || 'From Smithsonian magazine’s history and culture sections.',
      thumbnail: null,
      url: item.url,
      type: 'History',
      readTime: 6,
      category: 'modern',
      source: 'Smithsonian'
    }));
  } catch (err) {
    console.error('[Smithsonian] Fetch error:', err.message || err);
    return [];
  }
}

/**
 * =========================
 * Main collector
 * =========================
 */
async function fetchAllArticles(topicKey) {
  const label = topicKey ? `(topic=${topicKey})` : '(all wiki topics)';
  console.log('Fetching fresh articles...', label);

  let wikiPromise;
  if (!topicKey) {
    const topicKeys = Object.keys(WIKI_CATEGORY_TOPICS);
    const PER_TOPIC = 2;
    wikiPromise = Promise.all(topicKeys.map(k => fetchWikipediaByTopic(k, PER_TOPIC)))
      .then(arrays => arrays.flat());
  } else {
    wikiPromise = fetchWikipediaByTopic(topicKey, 6);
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

    if (!bypass && !topicKey && articleCache.length > 0 && (now - lastRefresh) < CACHE_DURATION) {
      console.log('Returning cached articles');
      return res.json({ articles: articleCache, cached: true });
    }

    const articles = await fetchAllArticles(topicKey || undefined);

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

// --- Debugger for Stanford Content ---
app.get('/debug/stanford', async (req, res) => {
  try {
    const cards = await fetchStanfordArticles(3);
    res.json({ count: cards.length, cards });
  } catch (err) {
    console.error('[DEBUG /debug/stanford] error:', err);
    res.status(500).json({ error: err.message || String(err) });
  }
});

// --- Debugger for Smithsonian Content ---
app.get('/debug/smithsonian', async (req, res) => {
  try {
    const raw = await smithsonianListHistoryArticles();
    const cards = await fetchSmithsonianArticles(3);
    res.json({
      rawCount: raw.length,
      cardCount: cards.length,
      perUrl: smithsonianDebug,
      rawSample: raw.slice(0, 5),
      cards
    });
  } catch (err) {
    console.error('[DEBUG /debug/smithsonian] error:', err);
    res.status(500).json({ error: err.message || String(err) });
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
