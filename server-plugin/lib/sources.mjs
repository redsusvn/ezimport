/**
 * Multi-source character discovery & card fetching (Chub.ai, CharaVault, HuggingFace, JanitorAI/JannyAI).
 */

import {
    stripHtmlPlain,
    slugify,
    parseJanitorUrl,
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

export async function browsePublicChars(body = {}) {
    const q = typeof body.query === 'string' ? body.query.trim().slice(0, 120) : '';
    const username = typeof body.username === 'string' ? body.username.trim().slice(0, 80) : '';
    const source = ['all', 'chub', 'charavault', 'huggingface', 'janitor'].includes(body.source) ? body.source : 'all';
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

    const tasks = [];
    if (source === 'all') {
        const cvOff = (doShuffle && !effectiveQ && page === 1) ? Math.floor(Math.random() * 450) : ((page - 1) * 40);
        const hfOff = (doShuffle && !effectiveQ && page === 1) ? Math.floor(Math.random() * 6100) : ((page - 1) * 40);
        const jPg = (doShuffle && !q && !tagId && page === 1) ? (1 + Math.floor(Math.random() * 20)) : page;
        tasks.push(fetchChub(40, chubBasePage), fetchCv(35, cvOff), fetchHf(35, hfOff));
        if (!username) tasks.push(fetchJannySearch({ q, tagId, nsfw: body.nsfw === true, sort, page: jPg, hitsPerPage: 40 }));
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
