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
// All Wikipedia calls share one paced queue, including retries.
const WIKI_GAP_MS = 450;
let wikiNextSlot = 0;
let wikiCooldownUntil = 0;
let wikiQueue = Promise.resolve();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wikiClient = axios.create();
async function wikiGet(url, options = {}) {
  const run = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = Math.max(0, wikiNextSlot - Date.now(), wikiCooldownUntil - Date.now());
      if (wait) await sleep(wait);
      wikiNextSlot = Date.now() + WIKI_GAP_MS;
      try {
        return await wikiClient.get(url, {
          ...options,
          timeout: options.timeout || 12000,
          headers: { 'User-Agent': process.env.WIKIPEDIA_USER_AGENT || 'Tuscanator2000/1.1 (educational Wikipedia reader; contact: https://github.com/charges/Tuscanator-2000-back-end-)', ...(options.headers || {}) }
        });
      } catch (err) {
        const status = err.response?.status;
        if (attempt === 2 || ![429, 502, 503, 504].includes(status) && !['ECONNABORTED','ETIMEDOUT'].includes(err.code)) throw err;
        const retryHeader = Number(err.response?.headers?.['retry-after']);
        const delay = Number.isFinite(retryHeader) && retryHeader > 0 ? Math.min(retryHeader * 1000, 60000) : Math.min(2500 * 2 ** attempt, 12000);
        if (status === 429) wikiCooldownUntil = Math.max(wikiCooldownUntil, Date.now() + delay);
        console.warn(`[WIKI] HTTP ${status || err.code}; retry ${attempt + 1} after ${delay}ms`);
        await sleep(delay);
      }
    }
  };
  const result = wikiQueue.then(run, run);
  wikiQueue = result.catch(() => {});
  return result;
}

const DAY = 24 * 60 * 60 * 1000;
const candidateCache = new Map();
const summaryCache = new Map();
const categoryCache = new Map();
const topicCache = new Map();
const topicInflight = new Map();
const cacheGet = (map, key) => { const item = map.get(key); return item && item.until > Date.now() ? item.value : null; };
const cachePut = (map, key, value, ttl = DAY) => map.set(key, { value, until: Date.now() + ttl });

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

async function wikiSearchTitles(srsearch, limit = 50) {
  const resp = await wikiGet('https://en.wikipedia.org/w/api.php', {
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

async function wikiSummariesForTitles(titles) {
  const cards = [];
  for (const title of titles) {
    let card = cacheGet(summaryCache, title);
    if (!card) {
      try {
        const resp = await wikiGet(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
        const d = resp.data;
        if (!d?.title || !d.extract) continue;
        card = {
          id: `wiki-${d.pageid || encodeURIComponent(d.title)}`,
          title: d.title, extract: d.extract,
          thumbnail: d.thumbnail?.source || d.originalimage?.source || null,
          url: d.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(d.title)}`,
          type: d.description || 'Article',
          readTime: Math.max(1, Math.ceil(d.extract.split(' ').length / 200)),
          category: categorizeArticle(d.title, d.extract), source: 'Wikipedia'
        };
        cachePut(summaryCache, title, card);
      } catch (err) { console.warn('[WIKI] Summary failed:', title, err.message); continue; }
    }
    cards.push({ ...card });
  }
  return cards;
}

async function getCategoryMembers(cmtitle, cmtype = 'page|subcat', cmlimit = 200, cmcontinue) {
  const resp = await wikiGet('https://en.wikipedia.org/w/api.php', {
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
  const missing = [];
  for (const title of titles) {
    const cached = cacheGet(categoryCache, title);
    if (cached) result.set(title, cached);
    else missing.push(title);
  }
  for (let i = 0; i < missing.length; i += 30) {
    const batch = missing.slice(i, i + 30);
    try {
      const response = await wikiGet('https://en.wikipedia.org/w/api.php', {
        params: { action: 'query', prop: 'categories', titles: batch.join('|'), cllimit: 100, format: 'json' }
      });
      for (const page of Object.values(response.data?.query?.pages || {})) {
        const cats = (page.categories || []).map(c => c.title.replace(/^Category:/, ''));
        result.set(page.title, cats);
        cachePut(categoryCache, page.title, cats);
      }
    } catch (err) { console.warn('[WIKI] Category metadata unavailable:', err.message); }
  }
  return result;
}

function relevantToTopic(article, topicKey, categories = [], origin = "") {
  if (!article?.title || NON_ARTICLES.test(article.title)) return false;
  const isFlorence = topicKey.startsWith('florence-');
  const geo = isFlorence ? FLORENCE_PLACES : TUSCAN_PLACES;
  const lead = `${article.title} ${article.extract || ''}`.slice(0, 700);
  const localCategory = categories.some(c => geo.test(c));
  const localLead = geo.test(lead);
  // A stray mention in a long article is not enough. The subject must be
  // geographically classified, or the introductory summary must establish the connection.
  const trustedLocalOrigin = origin.startsWith('Category:') &&
    (isFlorence ? /\b(?:florence|florentine)\b/i : /\b(?:tuscany|tuscan)\b/i).test(origin);
  if (!localCategory && !localLead && !trustedLocalOrigin) return false;

  const section = topicKey.replace(/^florence-|^tuscany-/, '');
  // Restaurant searches are especially vulnerable to incidental place mentions
  // (e.g. an American chain whose article happens to mention a Florence branch).
  // Require the establishment itself to be identified with the target region.
  if (section === 'restaurants') {
    const name = article.title.toLowerCase();
    const description = (article.extract || '').slice(0, 450);
    // This feed is about distinctive Tuscan establishments, not international
    // chains, branded luxury dining ventures or restaurant-industry articles.
    if (/\b(?:mcdonald'?s|burger king|kfc|subway|starbucks|pizza hut|domino'?s|gucci osteria)\b/i.test(name)) return false;
    const restaurantCategory = categories.some(c =>
      /\b(?:restaurants?|caf[eé]s?|coffeehouses?|trattorias?|osterias?)\b/i.test(c) && geo.test(c));
    const directRestaurantCategory = origin.startsWith('Category:') &&
      /\b(?:restaurants?|caf[eé]s?|coffeehouses?|trattorias?|osterias?)\b/i.test(origin) && geo.test(origin);
    // The first two sentences must establish the restaurant's own location,
    // rather than mentioning a Tuscan city somewhere later in its history.
    const intro = description.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ');
    const locatedHere = geo.test(intro) &&
      /\b(?:restaurant|trattoria|osteria|ristorante|caf[eé]|coffeehouse|establishment|eatery)\b/i.test(intro);
    if (!(restaurantCategory || directRestaurantCategory || locatedHere)) return false;
  }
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
  for (let offset = 0; offset < unique.length && selected.length < count && offset < 30; offset += 10) {
    const batch = unique.slice(offset, offset + 10);
    const cards = await wikiSummariesForTitles(batch);
    const categoryMap = await wikiCategoriesForTitles(cards.map(c => c.title));
    for (const card of cards) {
      const cats = categoryMap.get(card.title) || [];
      if (relevantToTopic(card, topicKey, cats, origins.get(card.title) || "")) {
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
  let cachedCandidates = cacheGet(candidateCache, topicKey);
  let candidates, origins;
  if (cachedCandidates) {
    candidates = cachedCandidates.titles;
    origins = new Map(cachedCandidates.origins);
  } else {
    candidates = [];
    origins = new Map();
    for (const cat of definition.categories) {
      try {
        const titles = await crawlCategories([cat], { maxDepth: 0, maxPages: 120 });
        for (const title of titles) { candidates.push(title); if (!origins.has(title)) origins.set(title, cat); }
      } catch (err) { console.warn('[WIKI] Category failed:', cat, err.message); }
    }
    for (const query of definition.searches) {
      try {
        for (const title of await wikiSearchTitles(query, 25)) {
          candidates.push(title);
          if (!origins.has(title)) origins.set(title, `search: ${query}`);
        }
      } catch (err) { console.warn('[WIKI] Search failed:', query, err.message); }
    }
    if (candidates.length) cachePut(candidateCache, topicKey, { titles: candidates, origins: [...origins] });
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
async function getTopicArticles(topicKey, count = 6, force = false, debug = false) {
  const previous = topicCache.get(topicKey)?.value || [];
  const fresh = !force && cacheGet(topicCache, topicKey);
  if (fresh) return { articles: fresh.slice(0, count), cached: true };
  if (topicInflight.has(topicKey)) {
    const articles = await topicInflight.get(topicKey);
    return { articles: articles.slice(0, count), cached: true };
  }
  const work = fetchWikipediaByTopic(topicKey, count, debug).then(articles => {
    if (articles.length) {
      cachePut(topicCache, topicKey, articles, 60 * 60 * 1000);
      return articles;
    }
    return previous; // Do not erase good content when Wikipedia is unavailable.
  });
  topicInflight.set(topicKey, work);
  try { return { articles: (await work).slice(0, count), cached: false }; }
  finally { topicInflight.delete(topicKey); }
}

// Main-screen article pool. A Wikipedia reload is permitted once per hour.
// Refreshing the display NEVER contacts Wikipedia.
const MAIN_COUNT = 10;
const RELOAD_INTERVAL = 60 * 60 * 1000;
const MAIN_TOPICS_PER_PULL = 6;
const mainPool = new Map();
let lastWikipediaPull = 0;
let reloadInProgress = false;
let reloadError = null;
let rotationIndex = 0;
const mainTopicKeys = Object.keys(TOPIC_DEFINITIONS);

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
function mainSelection() {
  // One random article per topic first, then fill remaining positions.
  const byTopic = new Map();
  for (const [key, articles] of mainPool) {
    const candidates = shuffled(articles || []);
    if (candidates.length) byTopic.set(key, candidates);
  }
  const selected = [], used = new Set();
  for (const key of shuffled([...byTopic.keys()])) {
    if (selected.length >= MAIN_COUNT) break;
    const article = byTopic.get(key).shift();
    if (article && !used.has(article.id)) { selected.push(article); used.add(article.id); }
  }
  const remainder = shuffled([...byTopic.values()].flat());
  for (const article of remainder) {
    if (selected.length >= MAIN_COUNT) break;
    if (!used.has(article.id)) { selected.push(article); used.add(article.id); }
  }
  return shuffled(selected);
}
function reloadState() {
  return {
    lastWikipediaPull,
    nextReloadAt: lastWikipediaPull + RELOAD_INTERVAL,
    reloadAllowed: !reloadInProgress && (!lastWikipediaPull || Date.now() >= lastWikipediaPull + RELOAD_INTERVAL),
    reloadInProgress,
    reloadError,
    poolSize: new Set([...mainPool.values()].flat().map(a => a.id)).size
  };
}
async function reloadMainPool() {
  if (reloadInProgress) return;
  reloadInProgress = true;
  reloadError = null;
  // Start of the last Wikipedia pull, not the last on-screen shuffle.
  lastWikipediaPull = Date.now();
  try {
    // Rotate through topic groups so subsequent hourly pulls broaden coverage.
    const keys = Array.from({length: MAIN_TOPICS_PER_PULL}, (_, i) =>
      mainTopicKeys[(rotationIndex + i) % mainTopicKeys.length]);
    rotationIndex = (rotationIndex + MAIN_TOPICS_PER_PULL) % mainTopicKeys.length;
    for (const key of keys) {
      try {
        // Force a new selection from the cached Wikipedia candidate list.
        // Wikipedia category and summary caches remain in effect.
        const { articles } = await getTopicArticles(key, 6, true, false);
        if (articles.length) {
          const old = mainPool.get(key) || [];
          mainPool.set(key, [...new Map([...old, ...articles].map(a => [a.id, a])).values()].slice(-40));
        }
      } catch (err) { console.warn('[MAIN] Topic reload failed:', key, err.message); }
    }
    if (!mainPool.size) reloadError = 'Wikipedia did not return any articles. Retry after the cooldown.';
  } catch (err) {
    reloadError = err.message;
    console.error('[MAIN] Reload failed:', err);
  } finally {
    reloadInProgress = false;
    console.log('[MAIN] Wikipedia pull finished:', reloadState());
  }
}

// Main screen: always shuffle the existing pool; no Wikipedia calls here.
app.get('/api/articles', async (req, res) => {
  try {
    const topicKey = String(req.query.topic || '').toLowerCase();
    if (topicKey && !TOPIC_DEFINITIONS[topicKey]) {
      return res.status(400).json({ error: `Unknown topic: ${topicKey}` });
    }
    if (!topicKey) {
      return res.json({ articles: mainSelection(), cached: true, topic: null, ...reloadState() });
    }
    const force = ['1','true'].includes(String(req.query.force || '').toLowerCase());
    const result = await getTopicArticles(topicKey, 6, force, String(req.query.debug) === '1');
    return res.json({ ...result, topic: topicKey, ...reloadState() });
  } catch (error) {
    console.error('[API] Articles failed:', error);
    res.status(500).json({ error: 'Failed to fetch articles' });
  }
});

app.get('/api/reload-status', (req, res) => res.json(reloadState()));
app.post('/api/reload', (req, res) => {
  const state = reloadState();
  if (state.reloadInProgress) return res.status(409).json({ error: 'Reload already in progress', ...state });
  if (!state.reloadAllowed) return res.status(429).json({ error: 'Wikipedia reload is available once per hour', ...state });
  // Respond immediately; frontend polls /api/reload-status until complete.
  void reloadMainPool();
  res.status(202).json({ started: true, ...reloadState() });
});

// --- health & root ---
app.get('/health', (req, res) => {
  const lastRefreshIso = lastWikipediaPull ? new Date(lastWikipediaPull).toISOString() : null;

  res.json({
    status: 'ok',
    cacheSize: reloadState().poolSize,
    lastRefresh: lastWikipediaPull,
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
  // Initial Wikipedia pull starts in the background, without blocking startup.
  void reloadMainPool();
});
