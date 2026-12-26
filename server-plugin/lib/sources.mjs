/**
 * Multi-source character discovery & card fetching (Chub.ai, CharaVault, HuggingFace, JanitorAI/JannyAI).
 */

import {
    stripHtmlPlain,
    slugify,
    parseJanitorUrl,
    parseSaucepanUrl,
    parseChubUrl,
    buildV2Card,
    normalizeRawCardObject,
    extractCharaFromPng,
} from './parser.mjs';

const JANNY_SEARCH_URL = 'https://search.jannyai.com/multi-search';
const JANNY_SEARCH_KEY = '88a6463b66e04fb07ba87ee3db06af337f492ce511d93df6e2d2968cb2ff2b30';

export const JANNY_TAGS = {
    1: 'Male', 2: 'Female', 3: 'Non-binary', 4: 'Celebrity', 5: 'OC', 6: 'Fictional', 8: 'Game',
    9: 'Anime', 10: 'Historical', 11: 'Royalty', 12: 'Detective', 13: 'Hero', 14: 'Villain',
    15: 'Magical', 16: 'Non-human', 17: 'Monster', 18: 'Monster Girl', 19: 'Alien', 20: 'Robot',
    22: 'Vampire', 25: 'Elf', 26: 'Multiple', 27: 'VTuber', 28: 'Dominant', 29: 'Submissive',
    30: 'Scenario', 32: 'Assistant', 34: 'Non-English', 38: 'RPG', 41: 'Books', 42: 'AnyPOV',
    43: 'Angst', 44: 'Demi-Human', 45: 'Enemies to Lovers', 46: 'Smut', 47: 'MLM', 48: 'WLW',
    49: 'Action', 50: 'Romance', 51: 'Horror', 52: 'Slice of Life', 53: 'Fantasy', 54: 'Drama',
    55: 'Comedy', 56: 'Mystery', 57: 'Sci-Fi', 59: 'Yandere', 60: 'Furry', 61: 'Movies/TV',
};

const ALLOWED_AVATAR_HOSTS = [
    'avatars.charhub.io',
    'image.jannyai.com',
    'ella.janitorai.com',
    'charavault.net',
    'chub.ai',
    'gateway.chub.ai',
    'huggingface.co',
    'cdn-uploads.huggingface.co',
    'saucepan.ai',
    'cdn.saucepan.ai',
];

async function fetchWithTimeout(url, init = {}, timeoutMs = 12_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function shuffleItems(arr) {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

function mapJannyHit(h) {
    const id = String(h?.id || '').toLowerCase();
    const name = String(h?.name || 'JanitorAI Character').trim().slice(0, 100);
    const plainDesc = stripHtmlPlain(h?.description || '').slice(0, 1800);
    const av = h?.avatar ? `https://image.jannyai.com/bot-avatars/${encodeURIComponent(String(h.avatar))}` : '';
    const tags = Array.isArray(h?.tagIds) ? h.tagIds.map(tid => JANNY_TAGS[Number(tid)]).filter(Boolean) : [];
    const s = slugify(name);
    return {
        source: 'janitor',
        source_label: 'JanitorAI',
        id: 'janny:' + id,
        janny_id: id,
        fullPath: id,
        name,
        creator: 'JanitorAI',
        tagline: plainDesc.slice(0, 150),
        description_plain: plainDesc,
        avatar_url: av,
        topics: tags.slice(0, 6),
        starCount: 0,
        nTokens: Number(h?.totalToken || h?.permanentToken || 0),
        isNsfw: Boolean(h?.isNsfw),
        janitor_url: `https://janitorai.com/characters/${id}_character-${s}`,
        janny_url: `https://jannyai.com/characters/${id}_character-${s}`,
    };
}

export async function fetchJannySearch({ q = '', tagId = null, nsfw = false, sort = 'random', page = 1, hitsPerPage = 40 } = {}) {
    const filters = ['isLowQuality = false'];
    if (!nsfw) filters.push('isNsfw = false');
    if (tagId && Number.isInteger(Number(tagId)) && JANNY_TAGS[Number(tagId)]) {
        filters.push(`tagIds = ${Number(tagId)}`);
    }
    const queryObj = {
        indexUid: 'janny-characters',
        q: String(q || '').slice(0, 120),
        filter: filters.join(' AND '),
        attributesToRetrieve: ['id', 'name', 'description', 'avatar', 'tagIds', 'isNsfw', 'permanentToken', 'totalToken', 'isLowQuality', 'createdAt', 'createdAtStamp'],
        hitsPerPage: Math.max(1, Math.min(100, hitsPerPage)),
        page: Math.max(1, Math.min(100, page)),
    };
    if (sort === 'last_activity_at') queryObj.sort = ['createdAtStamp:desc'];
    else if (sort === 'download_count' || sort === 'star_count' || sort === 'rating') queryObj.sort = ['totalToken:desc'];

    const res = await fetchWithTimeout(JANNY_SEARCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + JANNY_SEARCH_KEY },
        body: JSON.stringify({ queries: [queryObj] }),
    }, 10_000);
    if (!res.ok) return { src: 'janitor', total: 0, items: [] };
    const data = await res.json();
    const r0 = data?.results?.[0] || {};
    return {
        src: 'janitor',
        total: Number(r0.totalHits || r0.estimatedTotalHits || 0),
        items: (r0.hits || []).map(mapJannyHit),
    };
}

export async function lookupJannyByUuid(uuid, slugHint = '') {
    const target = String(uuid || '').toLowerCase();
    const queries = [];
    if (slugHint) queries.push(slugHint);
    queries.push(target);
    for (const q of queries) {
        const r = await fetchJannySearch({ q, nsfw: true, sort: 'relevance', page: 1, hitsPerPage: 25 }).catch(() => ({ items: [] }));
        const hit = (r.items || []).find(it => it.janny_id === target);
        if (hit) return hit;
    }
    return null;
}

function mapSaucepanHit(c, { openDefForced = false } = {}) {
    const id = String(c?.id || '').toLowerCase();
    const name = String(c?.display_name || c?.name || 'Saucepan Companion').trim().slice(0, 120);
    const shortDesc = String(c?.short_description || '').trim();
    const imgId = c?.image?.id ? String(c.image.id) : '';
    const avatarUrl = imgId ? `https://saucepan.ai/cdn/${encodeURIComponent(imgId)}/card` : '';
    const creator = c?.author_handle ? `@${String(c.author_handle).replace(/^@/, '')}` : 'Saucepan.ai';
    const tags = Array.isArray(c?.tags)
        ? c.tags.map(t => String(t || '').replace(/_/g, ' ').trim()).filter(Boolean)
        : [];
    return {
        source: 'saucepan',
        source_label: 'Saucepan.ai',
        id: 'saucepan:' + id,
        saucepan_id: id,
        fullPath: id,
        name,
        creator,
        tagline: shortDesc.slice(0, 160),
        description_plain: shortDesc,
        avatar_url: avatarUrl,
        topics: tags.slice(0, 6),
        starCount: Number(c?.favorite_count || 0),
        nTokens: Number(c?.card_token_count || 0),
        isNsfw: Boolean(c?.sus || c?.very_sus),
        openDefinition: Boolean(openDefForced || c?.open_definition),
        providersProfile: String(c?.providers_profile || ''),
        scenarioCount: Number(c?.scenario_count || 0),
        lorebookCount: Number(c?.lorebook_count || 0),
        saucepan_url: `https://saucepan.ai/companion/${id}`,
    };
}

const saucepanPolicyCache = new Map();

async function getSaucepanPolicyCached(companionId, authToken = '') {
    const id = String(companionId || '').toLowerCase();
    if (!id) return null;
    const hit = saucepanPolicyCache.get(id);
    if (hit && Date.now() - hit.ts < 15 * 60_000) return hit;
    const api = await fetchSaucepanCompanionApi(id, authToken).catch(() => null);
    const c = api?.companion;
    if (!c) return null;
    const entry = {
        ts: Date.now(),
        openDefinition: Boolean(c.open_definition),
        providersProfile: String(c.providers_profile || ''),
    };
    if (saucepanPolicyCache.size > 400) {
        const oldest = saucepanPolicyCache.keys().next().value;
        if (oldest) saucepanPolicyCache.delete(oldest);
    }
    saucepanPolicyCache.set(id, entry);
    return entry;
}

async function filterImportableSaucepanItems(items, authToken = '') {
    const out = [];
    const batchSize = 8;
    for (let i = 0; i < items.length; i += batchSize) {
        const slice = items.slice(i, i + batchSize);
        const policies = await Promise.all(slice.map(it => getSaucepanPolicyCached(it.saucepan_id, authToken)));
        slice.forEach((it, idx) => {
            const p = policies[idx];
            if (!p) return;
            if (p.openDefinition || p.providersProfile === 'custom_and_vetted') {
                out.push({
                    ...it,
                    openDefinition: Boolean(it.openDefinition || p.openDefinition),
                    providersProfile: p.providersProfile,
                });
            }
        });
    }
    return out;
}

async function callSaucepanSearchApi(payload, authToken = '') {
    const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': 'https://saucepan.ai',
        'Referer': 'https://saucepan.ai/search',
        'cf-edge-token-8af3': 'e3b0c44298fc1c14',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const res = await fetchWithTimeout('https://saucepan.ai/api/v1/search', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
    }, 10_000);
    if (!res.ok) return { ok: false, status: res.status, total: 0, items: [] };
    const data = await res.json();
    const list = Array.isArray(data?.companions) ? data.companions : [];
    return {
        ok: true,
        status: res.status,
        total: Number(data?.total_count || data?.total || list.length),
        items: list.map(mapSaucepanHit),
    };
}

function toSaucepanTagSlug(raw) {
    return String(raw || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

export async function fetchSaucepanSearch({
    q = '',
    username = '',
    tagName = '',
    nsfw = false,
    openDefOnly = false,
    importableOnly = false,
    sort = 'random',
    page = 1,
    pageSize = 36,
    saucepanToken = '',
} = {}) {
    const hasAuth = Boolean(saucepanToken);
    const orderBy = (sort === 'last_activity_at' && hasAuth)
        ? 'created'
        : ((sort === 'star_count' || sort === 'download_count' || sort === 'rating') ? 'popularity' : 'trending');
    const limit = Math.max(1, Math.min(48, Number(pageSize) || 36));
    const offset = (Math.max(1, Math.min(50, Number(page) || 1)) - 1) * limit;

    const qClean = String(q || '').trim();
    const userClean = String(username || '').replace(/^@/, '').trim().toLowerCase();
    const tagSlug = toSaucepanTagSlug(tagName);

    const basePayload = {
        sus: Boolean(nsfw),
        asc: false,
        order_by: orderBy,
        cnf_tags: tagSlug ? [[tagSlug]] : [],
        excluded_tags: [],
        fandom_tags: [],
        excluded_fandom_tags: [],
        match_all_fandom_tags: true,
        min_portrait_count: 0,
        min_lorebook_count: 0,
        has_playbook: false,
        min_scenario_count: 0,
        open_definition_only: Boolean(openDefOnly),
        text_search: hasAuth && qClean ? qClean : null,
        date_range: null,
        extra_spicy: nsfw ? null : false,
        limit,
        offset,
    };

    const finalize = async (items, total) => {
        let out = openDefOnly ? items.map(it => ({ ...it, openDefinition: true })) : items;
        if (importableOnly && !openDefOnly) {
            out = await filterImportableSaucepanItems(out, saucepanToken);
            return { src: 'saucepan', total: out.length, items: out };
        }
        return { src: 'saucepan', total, items: out };
    };

    // 1. Authenticated search: Saucepan natively supports full text_search & order_by=created!
    if (hasAuth) {
        if (userClean && !qClean && !openDefOnly) {
            try {
                const uRes = await fetchWithTimeout(`https://saucepan.ai/api/v2/users/${encodeURIComponent(userClean)}/companions?limit=${limit}&offset=${offset}`, {
                    headers: {
                        'Accept': 'application/json',
                        'Authorization': `Bearer ${saucepanToken}`,
                        'cf-edge-token-8af3': 'e3b0c44298fc1c14',
                        'Origin': 'https://saucepan.ai',
                    },
                }, 10_000);
                if (uRes.ok) {
                    const uData = await uRes.json();
                    const list = Array.isArray(uData?.companions) ? uData.companions : (Array.isArray(uData) ? uData : []);
                    if (list.length > 0) {
                        return await finalize(list.map(c => mapSaucepanHit(c, { openDefForced: openDefOnly })), list.length);
                    }
                }
            } catch { /* fallback to /api/v1/search */ }
        }
        const r = await callSaucepanSearchApi(basePayload, saucepanToken);
        if (r.ok) {
            const items = userClean
                ? r.items.filter(it => it.creator.toLowerCase().includes(userClean))
                : r.items;
            return await finalize(items, userClean ? items.length : r.total);
        }
    }

    // 2. Guest (unauthenticated) fallback: no keyword & no creator -> direct public browse
    if (!qClean && !userClean) {
        const r = await callSaucepanSearchApi({ ...basePayload, text_search: null, order_by: orderBy === 'created' ? 'trending' : orderBy });
        return await finalize(r.items, r.total);
    }

    // 3. Guest keyword/creator search: strictly filter results so unrecognized tag slugs NEVER return unrelated trending bots!
    const guestBase = { ...basePayload, text_search: null, order_by: orderBy === 'created' ? 'trending' : orderBy };
    const tasks = [];
    const seenSlugs = new Set();
    const pushTagQuery = (slug) => {
        if (!slug || slug.length < 2 || seenSlugs.has(slug)) return;
        seenSlugs.add(slug);
        const cnf = tagSlug && tagSlug !== slug ? [[tagSlug], [slug]] : [[slug]];
        tasks.push(callSaucepanSearchApi({ ...guestBase, cnf_tags: cnf, offset: 0, limit: 48 }));
    };

    if (qClean) {
        pushTagQuery(toSaucepanTagSlug(qClean));
        const words = qClean.split(/\s+/).map(toSaucepanTagSlug).filter(w => w.length >= 3);
        for (const w of words.slice(0, 2)) pushTagQuery(w);
    }

    tasks.push(
        callSaucepanSearchApi({ ...guestBase, order_by: 'trending', offset: 0, limit: 48 }),
        callSaucepanSearchApi({ ...guestBase, order_by: 'popularity', offset: 0, limit: 48 }),
        callSaucepanSearchApi({ ...guestBase, order_by: 'trending', offset: 48, limit: 48 }),
    );

    const settled = await Promise.allSettled(tasks);
    const byId = new Map();
    for (const s of settled) {
        if (s.status !== 'fulfilled' || !s.value) continue;
        for (const it of s.value.items) {
            if (!byId.has(it.id)) byId.set(it.id, it);
        }
    }

    const qTerms = qClean.toLowerCase().split(/\s+/).filter(Boolean);
    const matched = [];
    for (const it of byId.values()) {
        if (userClean && !it.creator.toLowerCase().includes(userClean)) continue;
        if (qTerms.length > 0) {
            const hay = `${it.name} ${it.creator} ${it.description_plain} ${(it.topics || []).join(' ')}`.toLowerCase();
            if (!qTerms.every(t => hay.includes(t))) continue;
        }
        matched.push(it);
    }

    const qLower = qClean.toLowerCase();
    matched.sort((a, b) => {
        const aTitle = qLower && a.name.toLowerCase().includes(qLower) ? 1 : 0;
        const bTitle = qLower && b.name.toLowerCase().includes(qLower) ? 1 : 0;
        if (aTitle !== bTitle) return bTitle - aTitle;
        return (b.starCount || 0) - (a.starCount || 0);
    });

    return await finalize(matched.slice(offset, offset + limit), matched.length);
}

export async function fetchSaucepanCompanionApi(companionId, authToken = '') {
    const id = String(companionId || '').trim();
    if (!id) return null;
    const headers = {
        'Accept': 'application/json',
        'Origin': 'https://saucepan.ai',
        'cf-edge-token-8af3': 'e3b0c44298fc1c14',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    try {
        const r = await fetchWithTimeout(`https://saucepan.ai/api/v2/companions/${encodeURIComponent(id)}`, { headers }, 10_000);
        if (!r.ok) return null;
        const data = await r.json();
        const c = data?.companion || data;
        if (!c || !c.id) return null;

        let openDef = null;
        if (c.open_definition && authToken) {
            try {
                const dr = await fetchWithTimeout(`https://saucepan.ai/api/v1/companion/definition?companion_id=${encodeURIComponent(id)}`, { headers }, 10_000);
                if (dr.ok) openDef = await dr.json();
            } catch { /* ignore */ }
        }
        return { companion: c, openDef };
    } catch {
        return null;
    }
}

function decodeHtmlEntities(str) {
    return String(str || '')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

export async function fetchSaucepanPublicMeta(companionUrl) {
    const info = parseSaucepanUrl(companionUrl);
    if (!info || info.type !== 'companion') return null;
    const url = `https://saucepan.ai/companion/${info.id}`;
    try {
        const res = await fetchWithTimeout(url, {
            headers: {
                'Accept': 'text/html',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            },
        }, 8_000);
        if (!res.ok) return { name: '', saucepan_url: url, avatar_url: '', description_plain: '', topics: ['Saucepan.ai'] };
        const html = await res.text();
        const getMeta = (prop) => {
            const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i'))
                || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
            return m ? decodeHtmlEntities(m[1]).trim() : '';
        };
        const rawTitle = getMeta('og:title');
        const name = rawTitle.replace(/\s*\|\s*Saucepan\s*$/i, '').trim();
        const description_plain = getMeta('og:description');
        let avatar_url = getMeta('og:image');
        if (avatar_url && /\/blurredcard$/i.test(avatar_url)) {
            avatar_url = avatar_url.replace(/\/blurredcard$/i, '/card');
        }
        return {
            name: name || 'Saucepan Companion',
            creator: 'Saucepan.ai',
            description_plain,
            avatar_url,
            topics: ['Saucepan.ai'],
            saucepan_url: url,
        };
    } catch {
        return { name: '', saucepan_url: url, avatar_url: '', description_plain: '', topics: ['Saucepan.ai'] };
    }
}

export async function browsePublicChars(body = {}) {
    const q = typeof body.query === 'string' ? body.query.trim().slice(0, 120) : '';
    const username = typeof body.username === 'string' ? body.username.trim().slice(0, 80) : '';
    const source = ['all', 'chub', 'charavault', 'huggingface', 'janitor', 'saucepan'].includes(body.source) ? body.source : 'all';
    const tagId = body.tag_id ? Number(body.tag_id) : null;
    const tagName = tagId && JANNY_TAGS[tagId] ? JANNY_TAGS[tagId] : '';
    const effectiveQ = q || (source !== 'janitor' && tagName ? tagName : '');
    const page = Math.max(1, Math.min(50, Number(body.page) || 1));
    const sort = ['random', 'download_count', 'star_count', 'last_activity_at', 'rating'].includes(body.sort) ? body.sort : 'random';
    const doShuffle = body.shuffle !== false && (sort === 'random' || body.shuffle === true || source === 'all');
    const nsfw = body.nsfw ? 'true' : 'false';
    const forks = body.include_forks ? '&include_forks=true' : '';
    const userQ = username ? '&username=' + encodeURIComponent(username) : '';

    const chubSort = sort === 'random' ? 'star_count' : sort;
    const chubBasePage = (doShuffle && !effectiveQ && page === 1) ? (1 + Math.floor(Math.random() * 14)) : page;
    const notices = [];

    const mapChub = (n) => ({
        source: 'chub',
        source_label: 'Chub.ai',
        id: 'chub:' + n.fullPath,
        fullPath: n.fullPath,
        name: n.name || 'Character',
        creator: (n.fullPath || '').split('/')[0] || '',
        tagline: (n.tagline || n.description || '').slice(0, 150),
        avatar_url: n.avatar_url || n.max_res_url || (`https://avatars.charhub.io/avatars/${n.fullPath}/chara_card_v2.png`),
        topics: Array.isArray(n.topics) ? n.topics.slice(0, 4) : [],
        starCount: n.starCount || 0,
        nTokens: n.nTokens || 0,
    });

    const fetchChub = async (first, pg) => {
        const qs = `search=${encodeURIComponent(effectiveQ)}&first=${first}&page=${pg}&namespace=characters&sort=${chubSort}&nsfw=${nsfw}${forks}${userQ}`;
        for (const host of ['https://api.chub.ai/search', 'https://gateway.chub.ai/search']) {
            try {
                const res = await fetchWithTimeout(`${host}?${qs}`, {
                    headers: { 'Accept': 'application/json', 'User-Agent': 'SillyTavern' },
                }, 12_000);
                if (res.ok) {
                    const data = await res.json();
                    return { src: 'chub', total: data?.data?.count || 0, items: (data?.data?.nodes || []).map(mapChub) };
                }
            } catch { /* try next host */ }
        }
        return { src: 'chub', total: 0, items: [], blocked: true };
    };

    const mapCv = (c) => ({
        source: 'charavault',
        source_label: 'CharaVault',
        id: 'cv:' + c.folder + '/' + c.file,
        cv_folder: c.folder || 'cards',
        cv_file: c.file,
        fullPath: (c.creator || 'vault') + '/' + (c.name || 'card'),
        name: c.name || 'Character',
        creator: c.creator || '',
        tagline: (c.description_preview || c.first_mes_preview || '').slice(0, 150),
        avatar_url: '',
        topics: Array.isArray(c.tags) ? c.tags.slice(0, 4) : [],
        starCount: Math.round((c.avg_rating || 0) * 100),
        nTokens: c.token_count || 0,
    });

    const fetchCv = async (limit, off) => {
        const cvUrl = `https://charavault.net/api/cards?limit=${limit}&offset=${off}&nsfw=${nsfw}`
            + (effectiveQ ? `&q=${encodeURIComponent(effectiveQ)}` : '')
            + (username ? `&creator=${encodeURIComponent(username)}` : '');
        const res = await fetchWithTimeout(cvUrl, { headers: { 'Accept': 'application/json', 'User-Agent': 'SillyTavern' } }, 12_000);
        if (!res.ok) return { src: 'charavault', total: 0, items: [] };
        const data = await res.json();
        return { src: 'charavault', total: data?.total || 0, items: (data?.results || []).map(mapCv) };
    };

    const fetchHf = async (len, off) => {
        const hfUrl = effectiveQ
            ? `https://datasets-server.huggingface.co/search?dataset=raincandy-u%2Fchub-ai-cards&config=default&split=train&query=${encodeURIComponent(effectiveQ)}&offset=${off}&length=${len}`
            : `https://datasets-server.huggingface.co/rows?dataset=raincandy-u%2Fchub-ai-cards&config=default&split=train&offset=${off}&length=${len}`;
        const res = await fetchWithTimeout(hfUrl, { headers: { 'Accept': 'application/json' } }, 12_000);
        if (!res.ok) return { src: 'huggingface', total: 0, items: [] };
        const data = await res.json();
        const items = (data?.rows || []).map(wrap => {
            const r = wrap?.row || wrap || {};
            let topics = [];
            try { topics = typeof r.topics === 'string' ? JSON.parse(r.topics) : (r.topics || []); } catch { /* ignore */ }
            const fp = r.fullPath ? String(r.fullPath).replace(/^\/+/, '') : '';
            const creatorName = String(r.creator || (fp.split('/')[0] || ''));
            if (nsfw === 'false' && Array.isArray(topics) && topics.some(t => String(t).toUpperCase() === 'NSFW')) return null;
            if (username && !creatorName.toLowerCase().includes(username.toLowerCase())) return null;
            return {
                source: 'huggingface',
                source_label: 'HF Mirror',
                id: 'hf:' + (fp || r.id),
                fullPath: fp || String(r.id || ''),
                name: r.card_name || r.name || 'Character',
                creator: creatorName,
                tagline: (r.tagline || String(r.description || '')).slice(0, 150),
                avatar_url: fp ? `https://avatars.charhub.io/avatars/${fp}/avatar.webp` : '',
                topics: Array.isArray(topics) ? topics.slice(0, 4) : [],
                starCount: r.starCount || 0,
                nTokens: r.nTokens || 0,
                hf_card: r,
            };
        }).filter(Boolean);
        return { src: 'huggingface', total: data?.num_rows_total || 6448, items };
    };

    const saucepanToken = typeof body._saucepanToken === 'string' ? body._saucepanToken : '';
    const openDefOnly = Boolean(body.open_definition_only);
    const importableOnly = Boolean(body.importable_only);
    const tasks = [];
    if (source === 'all') {
        const cvOff = (doShuffle && !effectiveQ && page === 1) ? Math.floor(Math.random() * 450) : ((page - 1) * 40);
        const hfOff = (doShuffle && !effectiveQ && page === 1) ? Math.floor(Math.random() * 6100) : ((page - 1) * 40);
        const jPg = (doShuffle && !q && !tagId && page === 1) ? (1 + Math.floor(Math.random() * 20)) : page;
        const sPg = (doShuffle && !q && !tagName && !username && !openDefOnly && !importableOnly && page === 1) ? (1 + Math.floor(Math.random() * 5)) : page;
        tasks.push(fetchChub(35, chubBasePage), fetchCv(30, cvOff), fetchHf(30, hfOff));
        tasks.push(fetchSaucepanSearch({ q, username, tagName, nsfw: body.nsfw === true, openDefOnly, importableOnly, sort, page: sPg, pageSize: 30, saucepanToken }));
        if (!username) tasks.push(fetchJannySearch({ q, tagId, nsfw: body.nsfw === true, sort, page: jPg, hitsPerPage: 35 }));
    } else if (source === 'chub') {
        const p1 = (page - 1) * 2 + (doShuffle && !effectiveQ ? 1 + Math.floor(Math.random() * 10) : 1);
        tasks.push(fetchChub(60, p1));
    } else if (source === 'charavault') {
        const off = (doShuffle && !effectiveQ && page === 1) ? Math.floor(Math.random() * 400) : ((page - 1) * 60);
        tasks.push(fetchCv(60, off));
    } else if (source === 'huggingface') {
        const off = (doShuffle && !effectiveQ && page === 1) ? Math.floor(Math.random() * 6000) : ((page - 1) * 60);
        tasks.push(fetchHf(60, off));
    } else if (source === 'janitor') {
        const jPg = (doShuffle && !q && !tagId && page === 1) ? (1 + Math.floor(Math.random() * 10)) : page;
        tasks.push(fetchJannySearch({ q, tagId, nsfw: body.nsfw === true, sort, page: jPg, hitsPerPage: 60 }));
    } else if (source === 'saucepan') {
        const sPg = (doShuffle && !q && !tagName && !username && !openDefOnly && !importableOnly && page === 1) ? (1 + Math.floor(Math.random() * 5)) : page;
        tasks.push(fetchSaucepanSearch({ q, username, tagName, nsfw: body.nsfw === true, openDefOnly, importableOnly, sort, page: sPg, pageSize: 48, saucepanToken }));
    }

    const settled = await Promise.allSettled(tasks);
    let combined = [];
    const sourceTotals = {};
    let chubBlocked = false;

    for (const s of settled) {
        if (s.status === 'fulfilled' && s.value) {
            if (s.value.blocked) chubBlocked = true;
            const k = s.value.src || 'other';
            sourceTotals[k] = Math.max(sourceTotals[k] || 0, s.value.total || 0);
            combined.push(...(s.value.items || []));
        }
    }

    // Automatic fallback to HF Chub mirror if user selected Chub only and Chub blocked requests
    if (source === 'chub' && chubBlocked && combined.length === 0) {
        notices.push('Chub.ai đang chặn yêu cầu từ mạng hiện tại — tự động chuyển sang kho mirror Chub trên HuggingFace.');
        const hfRes = await fetchHf(60, (page - 1) * 60).catch(() => ({ total: 0, items: [] }));
        combined.push(...(hfRes.items || []));
        sourceTotals.huggingface = hfRes.total || 0;
    }

    const seen = new Set();
    const deduped = combined.filter(it => {
        const k = (it.name || '').trim().toLowerCase() + '::' + it.source;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });

    const finalItems = (doShuffle ? shuffleItems(deduped) : deduped).slice(0, 120);
    const totalCount = Object.values(sourceTotals).reduce((a, b) => a + b, 0);

    return {
        success: true,
        count: totalCount || finalItems.length,
        items: finalItems,
        shuffled: doShuffle,
        notice: notices.join(' '),
    };
}

export async function fetchFullCard(body = {}) {
    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    let src = body.source || '';
    let fullPath = typeof body.full_path === 'string' ? body.full_path.trim().replace(/^\/+/, '') : '';

    if (rawUrl) {
        const sInfo = parseSaucepanUrl(rawUrl);
        if (sInfo) {
            src = 'saucepan';
            body = { ...body, saucepan_id: sInfo.id, saucepan_url: rawUrl };
        } else {
            const jInfo = parseJanitorUrl(rawUrl);
            if (jInfo) {
                src = 'janitor';
                body = { ...body, janny_id: jInfo.uuid, slug: jInfo.slug };
            } else {
                const cPath = parseChubUrl(rawUrl);
                if (cPath) {
                    src = 'chub';
                    fullPath = cPath;
                }
            }
        }
    }

    if (src === 'saucepan') {
        let meta = body.saucepan_meta && typeof body.saucepan_meta === 'object' ? body.saucepan_meta : null;
        const spId = body.saucepan_id || meta?.saucepan_id || parseSaucepanUrl(body.saucepan_url || rawUrl)?.id || '';
        const spUrl = meta?.saucepan_url || body.saucepan_url || (spId ? `https://saucepan.ai/companion/${spId}` : '');
        const spToken = typeof body._saucepanToken === 'string' ? body._saucepanToken : '';

        // Fetch Saucepan companion details over fast HTTP API (<250ms) — never block Preview on cold-starting a browser!
        const apiDetails = spId ? await fetchSaucepanCompanionApi(spId, spToken).catch(() => null) : null;
        const c = apiDetails?.companion || null;
        const openDef = apiDetails?.openDef || null;

        if (!meta && !c && spUrl) {
            meta = await fetchSaucepanPublicMeta(spUrl);
        }

        const name = String(c?.display_name || c?.name || meta?.name || 'Saucepan Companion').trim().slice(0, 120);
        const creator = c?.author_handle
            ? `@${String(c.author_handle).replace(/^@/, '')}`
            : (meta?.creator || 'Saucepan.ai');
        const avatarUrl = c?.image?.id
            ? `https://saucepan.ai/cdn/${encodeURIComponent(c.image.id)}/card`
            : (meta?.avatar_url || body.avatar_url || '');
        const tags = Array.isArray(c?.tags) && c.tags.length
            ? c.tags.map(t => String(t || '').replace(/_/g, ' ').trim()).filter(Boolean)
            : (Array.isArray(meta?.topics) && meta.topics.length ? meta.topics : ['Saucepan.ai']);

        const apiScenarios = Array.isArray(c?.starting_scenarios) ? c.starting_scenarios.map(s => String(s?.message || '').trim()).filter(Boolean) : [];
        const allGreetings = apiScenarios.length
            ? apiScenarios
            : (Array.isArray(openDef?.starting_scenarios) && openDef.starting_scenarios.length
                ? openDef.starting_scenarios.map(s => String(s?.message || '').trim()).filter(Boolean)
                : []);

        const firstMes = allGreetings[0] || `*${name} turns toward you.* "Hello, {{user}}."`;
        const altGreetings = allGreetings.slice(1);

        const fullBio = String(
            c?.full_description
            || c?.short_description
            || meta?.description_plain
            || meta?.tagline
            || ''
        ).trim();

        const hasOpenDef = Boolean(openDef?.card && String(openDef.card).trim());
        const description = hasOpenDef
            ? String(openDef.card).trim()
            : (fullBio || `Companion from Saucepan.ai (${name}).`);

        const card = buildV2Card({
            name,
            description,
            mes_example: String(openDef?.example_dialogue || '').trim(),
            system_prompt: [openDef?.advanced_prompt, openDef?.formatting_instructions].filter(Boolean).join('\n\n').trim(),
            creator_notes: fullBio || `Source: ${spUrl}`,
            first_mes: firstMes,
            alternate_greetings: altGreetings,
            tags,
            creator,
            source: hasOpenDef ? 'saucepan-open-definition' : 'saucepan-catalog',
            source_url: spUrl,
        });

        const needsBrowserPreview = Boolean(!hasOpenDef && spUrl && (!c?.full_description || allGreetings.length === 0));

        return {
            card,
            avatar_url: avatarUrl,
            is_metadata_only: !hasOpenDef,
            open_definition: hasOpenDef,
            needs_browser_preview: needsBrowserPreview,
            providers_profile: c?.providers_profile || '',
            scenario_count: Number(c?.scenario_count || meta?.scenarioCount || 0),
            lorebook_count: Number(c?.lorebook_count || meta?.lorebookCount || 0),
            saucepan_url: spUrl,
            saucepan_meta: meta || (c ? mapSaucepanHit(c) : null),
        };
    }

    if (src === 'janitor') {
        let meta = body.janny_meta && typeof body.janny_meta === 'object' ? body.janny_meta : null;
        if (!meta && body.janny_id) {
            meta = await lookupJannyByUuid(body.janny_id, body.slug || '');
        }
        if (!meta) {
            throw new Error('Không tìm thấy nhân vật JanitorAI này trên JannyAI index. Hãy dùng tab JanitorAI Proxy Capture để import đầy đủ trực tiếp từ JanitorAI.');
        }
        const name = String(meta.name || 'JanitorAI Character').trim().slice(0, 100);
        const descPlain = String(meta.description_plain || meta.tagline || '').trim();
        const tags = Array.isArray(meta.topics) ? meta.topics : [];
        const card = buildV2Card({
            name,
            description: descPlain || `Character imported from JanitorAI catalog (${name}).`,
            creator_notes: `Imported from JanitorAI catalog (metadata only). For full hidden definition, use JanitorAI Proxy Capture.\nSource: ${meta.janitor_url || ''}`,
            first_mes: `*${name} turns toward you.* "Hello, {{user}}."`,
            tags,
            creator: 'JanitorAI',
            source: 'janitor-catalog',
            source_url: meta.janitor_url || '',
        });
        return {
            card,
            avatar_url: meta.avatar_url || '',
            is_metadata_only: true,
            janitor_url: meta.janitor_url || '',
            janny_url: meta.janny_url || '',
            janny_meta: meta,
        };
    }

    if (src === 'huggingface' && body.hf_card) {
        const card = normalizeRawCardObject(body.hf_card, 'huggingface', body.full_path ? `https://chub.ai/characters/${body.full_path}` : '');
        return {
            card,
            avatar_url: body.avatar_url || (fullPath ? `https://avatars.charhub.io/avatars/${fullPath}/avatar.webp` : ''),
            is_metadata_only: false,
        };
    }

    if (src === 'charavault' && body.cv_file) {
        const dir = encodeURIComponent(body.cv_folder || 'cards');
        const f = encodeURIComponent(body.cv_file);
        const r = await fetchWithTimeout(`https://charavault.net/api/cards/${dir}/${f}`, {
            headers: { 'Accept': 'application/json', 'User-Agent': 'SillyTavern' },
        }, 12_000);
        if (!r.ok) throw new Error(`CharaVault trả về HTTP ${r.status}`);
        const raw = await r.json();
        return {
            card: normalizeRawCardObject(raw, 'charavault', `https://charavault.net/api/cards/${dir}/${f}`),
            avatar_url: body.avatar_url || '',
            is_metadata_only: false,
        };
    }

    // Default: Chub.ai
    if (!fullPath || fullPath.includes('..') || /[?#]/.test(fullPath)) {
        throw new Error('Cần đường dẫn nhân vật hợp lệ (ví dụ: https://chub.ai/characters/creator/name hoặc link JanitorAI).');
    }

    const pngUrl = `https://avatars.charhub.io/avatars/${fullPath}/chara_card_v2.png`;
    try {
        const pRes = await fetchWithTimeout(pngUrl, { headers: { 'User-Agent': 'SillyTavern' } }, 12_000);
        if (pRes.ok) {
            const pngBuf = Buffer.from(await pRes.arrayBuffer());
            const extracted = extractCharaFromPng(pngBuf);
            const card = normalizeRawCardObject(extracted, 'chub', `https://chub.ai/characters/${fullPath}`);
            return {
                card,
                png_base64: pngBuf.toString('base64'),
                avatar_url: pngUrl,
                is_metadata_only: false,
            };
        }
    } catch { /* fallback to gateway JSON */ }

    const gRes = await fetchWithTimeout(`https://gateway.chub.ai/api/characters/${fullPath}?full=true`, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'SillyTavern' },
    }, 12_000);
    if (!gRes.ok) throw new Error(`Không tải được thẻ từ Chub.ai (HTTP ${gRes.status})`);
    const node = await gRes.json();
    const card = normalizeRawCardObject(node, 'chub', `https://chub.ai/characters/${fullPath}`);
    return {
        card,
        avatar_url: node?.node?.avatar_url || node?.node?.max_res_url || pngUrl,
        is_metadata_only: false,
    };
}

export async function fetchAvatarSafe(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || ''));
    } catch {
        throw new Error('Invalid avatar URL');
    }
    if (parsed.protocol !== 'https:') throw new Error('Only HTTPS avatar URLs allowed');
    if (!ALLOWED_AVATAR_HOSTS.includes(parsed.hostname.toLowerCase())) {
        throw new Error('Avatar host not allowed');
    }
    const res = await fetchWithTimeout(parsed.toString(), {
        headers: { 'User-Agent': 'SillyTavern', 'Accept': 'image/*,*/*;q=0.8' },
    }, 10_000);
    if (!res.ok) throw new Error(`Avatar fetch HTTP ${res.status}`);
    const contentType = res.headers.get('content-type') || 'image/webp';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) throw new Error('Avatar too large');
    return { buf, contentType };
}
