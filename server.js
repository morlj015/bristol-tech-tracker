import express from 'express';
import fetch from 'node-fetch';
import * as cheerio from 'cheerio';
import robotsParser from 'robots-parser';
import fs from 'fs/promises';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, 'jobs-cache.json');
const CACHE_TTL  = 24 * 60 * 60 * 1000; // 24 h
const BOT_UA     = 'BristolTechTracker/1.0 (public job listing checker)';
const TIMEOUT_MS = 10_000;

// ─── Adzuna config ─────────────────────────────────────────────────────────────
const ADZUNA_APP_ID    = process.env.ADZUNA_APP_ID;
const ADZUNA_APP_KEY   = process.env.ADZUNA_APP_KEY;
const ADZUNA_CACHE_FILE = path.join(__dirname, 'adzuna-cache.json');
const ADZUNA_CACHE_TTL  = 4 * 60 * 60 * 1000; // 4 h

// ─── Company data (loaded from companies.csv) ─────────────────────────────────

// Edit companies.csv to add, remove, or update companies — no code changes needed.
// Columns: name, type, lat, lng, address, website, jobsUrl, atsType, atsSlug
// atsType values: greenhouse | lever | workable | generic
// atsSlug: leave blank for generic

function parseCSV(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const [headerLine, ...dataLines] = lines;
  const headers = splitCSVRow(headerLine);
  return dataLines
    .filter(l => l.trim())
    .map(line => {
      const cols = splitCSVRow(line);
      return Object.fromEntries(headers.map((h, i) => [h, cols[i] ?? '']));
    });
}

function splitCSVRow(row) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '"') {
      if (inQuotes && row[i + 1] === '"') { cur += '"'; i++; } // escaped quote
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      fields.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

const CSV_FILE = path.join(__dirname, 'companies.csv');
const COMPANIES = parseCSV(readFileSync(CSV_FILE, 'utf-8')).map(row => ({
  name:    row.name,
  type:    row.type,
  lat:     parseFloat(row.lat),
  lng:     parseFloat(row.lng),
  address: row.address,
  website: row.website,
  jobsUrl: row.jobsUrl,
  ats:     { type: row.atsType, ...(row.atsSlug ? { slug: row.atsSlug } : {}) },
}));

console.log(`[data] Loaded ${COMPANIES.length} companies from companies.csv`);

// ─── Cache helpers ─────────────────────────────────────────────────────────────

async function loadCache() {
  try {
    return JSON.parse(await fs.readFile(CACHE_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

async function saveCache(cache) {
  await fs.writeFile(CACHE_FILE, JSON.stringify(cache, null, 2));
}

// ─── Fetch with timeout ────────────────────────────────────────────────────────

function timedFetch(url, opts = {}) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

// ─── Robots.txt gate ───────────────────────────────────────────────────────────

async function isAllowed(pageUrl) {
  try {
    const { origin } = new URL(pageUrl);
    const robotsUrl  = `${origin}/robots.txt`;
    const res        = await timedFetch(robotsUrl, { headers: { 'User-Agent': BOT_UA } });
    if (!res.ok) return true; // no robots.txt → assume allowed
    const text   = await res.text();
    const robots = robotsParser(robotsUrl, text);
    return robots.isAllowed(pageUrl, BOT_UA) !== false;
  } catch {
    return true; // network err → assume allowed
  }
}

// ─── ATS integrations ─────────────────────────────────────────────────────────

async function checkGreenhouse(slug) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`;
  try {
    const res = await timedFetch(url, { headers: { 'User-Agent': BOT_UA } });
    if (!res.ok) return empty();
    const { jobs = [] } = await res.json();
    const hits = jobs.filter(j => {
      const loc = (j.location?.name || '').toLowerCase();
      return loc.includes('bristol') || loc.includes('remote')
          || loc.includes('united kingdom') || loc.includes(' uk')
          || loc === '';
    });
    return result(hits.length, hits.map(j => j.title));
  } catch {
    return empty();
  }
}

async function checkLever(slug) {
  const url = `https://api.lever.co/v0/postings/${slug}`;
  try {
    const res = await timedFetch(url, { headers: { 'User-Agent': BOT_UA } });
    if (!res.ok) return empty();
    const postings = await res.json();
    const hits = (Array.isArray(postings) ? postings : []).filter(p => {
      const loc = (p.categories?.location || '').toLowerCase();
      return loc.includes('bristol') || loc.includes(' uk')
          || loc.includes('remote') || loc === '';
    });
    return result(hits.length, hits.map(p => p.text));
  } catch {
    return empty();
  }
}

async function checkWorkable(subdomain) {
  const url = `https://www.workable.com/api/accounts/${subdomain}/jobs`;
  try {
    const res = await timedFetch(url, {
      headers: { 'User-Agent': BOT_UA, Accept: 'application/json' },
    });
    if (!res.ok) return empty();
    const { results = [] } = await res.json();
    const hits = results.filter(j =>
      (j.city || '').toLowerCase().includes('bristol') || j.remote === true
    );
    return result(hits.length, hits.map(j => j.title));
  } catch {
    return empty();
  }
}

// ─── Generic cheerio scraper ───────────────────────────────────────────────────

async function checkGeneric(jobsUrl) {
  try {
    if (!(await isAllowed(jobsUrl))) {
      console.log(`[robots] blocked: ${jobsUrl}`);
      return empty();
    }

    const res = await timedFetch(jobsUrl, {
      headers: { 'User-Agent': BOT_UA, Accept: 'text/html' },
    });
    if (!res.ok) return empty();

    const $ = cheerio.load(await res.text());
    const roles = [];
    const seen  = new Set();

    $('h1,h2,h3,h4,li,a').each((_, el) => {
      const text = $(el).text().trim().replace(/\s+/g, ' ');
      if (text.length < 6 || text.length > 120 || seen.has(text)) return;
      seen.add(text);
      const lo = text.toLowerCase();
      if (
        lo.includes('engineer') || lo.includes('developer') ||
        lo.includes('scientist') || lo.includes('designer') ||
        lo.includes('manager') || lo.includes('analyst') ||
        lo.includes('architect') || lo.includes('researcher') ||
        lo.includes('technician') || lo.includes('software') ||
        (lo.includes('bristol') && lo.includes('role'))
      ) {
        roles.push(text);
      }
    });

    return result(roles.length, roles);
  } catch (err) {
    console.error(`[scrape] ${jobsUrl}: ${err.message}`);
    return empty();
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function empty() {
  return { hasOpenRoles: false, count: 0, roles: [] };
}
function result(count, roles) {
  return { hasOpenRoles: count > 0, count, roles: roles.slice(0, 5) };
}

// ─── Per-company check with cache ─────────────────────────────────────────────

async function checkCompany(company, force = false) {
  const cache = await loadCache();
  const key   = company.name;
  const entry = cache[key];

  if (!force && entry && Date.now() - entry.timestamp < CACHE_TTL) {
    return entry.data;
  }

  const { ats } = company;
  let data;
  if      (ats.type === 'greenhouse') data = await checkGreenhouse(ats.slug);
  else if (ats.type === 'lever')      data = await checkLever(ats.slug);
  else if (ats.type === 'workable')   data = await checkWorkable(ats.slug);
  else                                data = await checkGeneric(company.jobsUrl);

  cache[key] = { timestamp: Date.now(), data };
  await saveCache(cache);
  return data;
}

// ─── New Civil Engineer careers scraper ──────────────────────────────────────

const NCE_URL        = 'https://www.newcivilengineercareers.com/jobs';
const NCE_CACHE_KEY  = '__nce__';
const SOUTH_WEST     = ['bristol', 'bath', 'south west', 'somerset', 'gloucestershire',
                        'wiltshire', 'swindon', 'filton', 'aztec west', 'almondsbury'];

async function scrapeNCE(force = false) {
  const cache = await loadCache();
  const entry = cache[NCE_CACHE_KEY];
  if (!force && entry && Date.now() - entry.timestamp < CACHE_TTL) {
    return entry.data;
  }

  const jobs = [];
  try {
    // Fetch up to 3 pages (NCE has 16 jobs/page)
    for (let page = 0; page <= 2; page++) {
      const url = page === 0 ? NCE_URL : `${NCE_URL}?page=${page}`;
      const res = await timedFetch(url, { headers: { 'User-Agent': BOT_UA } });
      if (!res.ok) break;

      const $ = cheerio.load(await res.text());
      const rows = $('.views-row');
      if (rows.length === 0) break;

      rows.each((_, row) => {
        const el      = $(row);
        const titleEl = el.find('a.recruiter-job-link').last();
        const title   = titleEl.text().trim();
        const url     = titleEl.attr('href') || '';
        if (!title || !url) return;

        // Company name has a specific class
        const company = el.find('.recruiter-company-profile-job-organization').text().trim();

        // Location is a plain text node immediately after the company element —
        // grab all short (<60 char) text-only spans/divs that aren't labels
        let location = '';
        el.find('span, div').each((_, node) => {
          const n = $(node);
          if (n.children().length > 0) return; // skip containers
          const txt = n.text().trim();
          if (txt.length > 3 && txt.length < 60 &&
              !txt.includes('Bookmark') && !txt.includes('Featured') &&
              !txt.includes('published') && !/^\d/.test(txt) &&
              txt !== company && txt !== title &&
              !el.find('a.recruiter-job-link').is(n)) {
            if (!location) location = txt;
          }
        });

        // Filter: title + location must mention South West or be remote UK
        const haystack = (title + ' ' + location + ' ' + company).toLowerCase();
        const isSouthWest = SOUTH_WEST.some(kw => haystack.includes(kw));
        const isRemoteUK  = haystack.includes('remote') &&
          (haystack.includes(' uk') || haystack.includes('united kingdom') ||
           haystack.includes('england') || !haystack.includes('ireland'));
        if (!isSouthWest && !isRemoteUK) return;

        jobs.push({ title, company, location, url });
      });

      await new Promise(r => setTimeout(r, 1200)); // respect crawl-delay
    }
  } catch (err) {
    console.error('[nce]', err.message);
  }

  console.log(`[nce] found ${jobs.length} Bristol/South West jobs`);
  cache[NCE_CACHE_KEY] = { timestamp: Date.now(), data: jobs };
  await saveCache(cache);
  return jobs;
}

// ─── Express ──────────────────────────────────────────────────────────────────

const app = express();
app.use(express.static(path.join(__dirname)));

// Static company list (no ATS internals exposed)
app.get('/api/companies', (_req, res) => {
  res.json(
    COMPANIES.map(({ ats: _ats, ...rest }) => ({ ...rest, hasOpenRoles: false }))
  );
});

// Live job status — runs scrapes (cached 24 h per domain)
app.get('/api/jobs', async (req, res) => {
  const force = req.query.force === 'true';
  console.log(`[api/jobs] force=${force} — checking ${COMPANIES.length} companies…`);

  const settled = await Promise.allSettled(
    COMPANIES.map(co =>
      checkCompany(co, force)
        .then(data => ({ name: co.name, ...data }))
    )
  );

  const companies = settled.map((r, i) =>
    r.status === 'fulfilled'
      ? r.value
      : { name: COMPANIES[i].name, ...empty() }
  );

  const hiring = companies.filter(c => c.hasOpenRoles).length;
  console.log(`[api/jobs] done — ${hiring} companies hiring`);

  res.json({ updatedAt: Date.now(), companies });
});

// Job board listings (New Civil Engineer)
app.get('/api/board-jobs', async (req, res) => {
  const force = req.query.force === 'true';
  try {
    const jobs = await scrapeNCE(force);
    res.json({ updatedAt: Date.now(), source: 'New Civil Engineer Careers', jobs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Adzuna helpers ────────────────────────────────────────────────────────────

async function fetchAdzunaCategory(category) {
  const url = `https://api.adzuna.com/v1/api/jobs/gb/search/1` +
    `?app_id=${ADZUNA_APP_ID}&app_key=${ADZUNA_APP_KEY}` +
    `&where=bristol&results_per_page=50&category=${category}&sort_by=date`;
  const res = await timedFetch(url, { headers: { 'User-Agent': BOT_UA } });
  if (!res.ok) throw new Error(`Adzuna ${category}: HTTP ${res.status}`);
  const body = await res.json();
  return (body.results || []).map(j => ({
    id:          j.id,
    title:       j.title,
    company:     j.company?.display_name || 'Unknown',
    location:    j.location?.display_name || 'Bristol',
    lat:         j.latitude  || null,
    lng:         j.longitude || null,
    salaryMin:   j.salary_min ? Math.round(j.salary_min) : null,
    salaryMax:   j.salary_max ? Math.round(j.salary_max) : null,
    url:         j.redirect_url,
    category,
    created:     j.created,
  }));
}

async function getAdzunaJobs(force = false) {
  try {
    const raw = await fs.readFile(ADZUNA_CACHE_FILE, 'utf-8');
    const cache = JSON.parse(raw);
    if (!force && Date.now() - cache.timestamp < ADZUNA_CACHE_TTL) {
      return cache.jobs;
    }
  } catch { /* no cache yet */ }

  const [techJobs, engJobs, fintechJobs] = await Promise.all([
    fetchAdzunaCategory('it-jobs'),
    fetchAdzunaCategory('engineering-jobs'),
    fetchAdzunaCategory('accounting-finance-jobs'),
  ]);

  // Deduplicate by id
  const seen = new Set();
  const jobs = [...techJobs, ...engJobs, ...fintechJobs].filter(j => {
    if (seen.has(j.id)) return false;
    seen.add(j.id);
    return true;
  });

  await fs.writeFile(ADZUNA_CACHE_FILE, JSON.stringify({ timestamp: Date.now(), jobs }, null, 2));
  return jobs;
}

app.get('/api/adzuna', async (req, res) => {
  if (!ADZUNA_APP_ID || !ADZUNA_APP_KEY) {
    return res.status(503).json({ error: 'Adzuna credentials not configured' });
  }
  try {
    const force = req.query.force === 'true';
    const jobs  = await getAdzunaJobs(force);
    res.json({ updatedAt: Date.now(), jobs });
  } catch (err) {
    console.error('[adzuna]', err.message);
    res.status(502).json({ error: 'Failed to fetch Adzuna jobs' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () =>
  console.log(`Bristol Tech Tracker → http://localhost:${PORT}`)
);
