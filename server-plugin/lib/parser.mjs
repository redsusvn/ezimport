/**
 * Character card parsing, normalization, and PNG tEXt ('chara') utilities for ezimport.
 */

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Precomputed CRC32 table for PNG chunks
const CRC_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        tbl[n] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

export function stripHtmlPlain(html) {
    return String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
        .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ')
        .trim();
}

export function slugify(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) || 'character';
}

export function parseJanitorUrl(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/(?:janitorai|jannyai)\.com\/characters\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_character-([^/?#]+)|_([^/?#]+))?/i);
    if (m) {
        const slug = (m[2] || m[3] || '').replace(/[-_]+/g, ' ').trim();
        return { uuid: m[1].toLowerCase(), slug };
    }
    const bare = s.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (bare) return { uuid: bare[1].toLowerCase(), slug: '' };
    return null;
}

export function parseChubUrl(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/(?:venus\.)?chub\.ai\/characters\/([^/?#]+\/[^/?#]+)/i);
    if (m) return m[1].replace(/^\/+|\/+$/g, '');
    return null;
}

export function parseSaucepanUrl(raw) {
    const s = String(raw || '').trim();
    const comp = s.match(/saucepan\.ai\/companion\/([a-z0-9-]{8,})/i);
    if (comp) return { type: 'companion', id: comp[1].toLowerCase() };
    const chat = s.match(/saucepan\.ai\/chat\/([a-z0-9-]{8,})(?:\/chat)?(?:[/?#]|$)/i);
    if (chat) return { type: 'chat', id: chat[1].toLowerCase() };
    return null;
}

function escapeRegExpLit(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isUsableCharName(raw) {
    const s = String(raw || '').trim();
    if (!s || s === '.' || s === '..') return false;
    return /[\p{L}\p{N}]/u.test(s);
}

export function sanitizeCharName(raw, fallback = 'Imported Character') {
    const clean = String(raw || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .trim()
        .slice(0, 120);
    return isUsableCharName(clean) ? clean : fallback;
}

export function buildV2Card(fields = {}) {
    const name = sanitizeCharName(fields.name, 'Imported Character');
    const description = String(fields.description || '').trim();
    const personality = String(fields.personality || '').trim();
    const scenario = String(fields.scenario || '').trim();
    const first_mes = String(fields.first_mes || fields.greeting || `*${name} turns toward you.* "Hello, {{user}}."`).trim();
    const mes_example = String(fields.mes_example || fields.examples || '').trim();
    const system_prompt = String(fields.system_prompt || '').trim();
    const post_history_instructions = String(fields.post_history_instructions || '').trim();
    const creator_notes = String(fields.creator_notes || '').trim();
    const creator = String(fields.creator || '').trim();
    const alternate_greetings = Array.isArray(fields.alternate_greetings)
        ? fields.alternate_greetings.map(g => String(g || '').trim()).filter(Boolean)
        : [];
    const tags = Array.isArray(fields.tags)
        ? fields.tags.map(t => String(t || '').trim()).filter(Boolean)
        : [];

    const data = {
        name,
        description,
        personality,
        scenario,
        first_mes,
        mes_example,
        creator_notes,
        system_prompt,
        post_history_instructions,
        alternate_greetings,
        tags,
        creator,
        character_version: String(fields.character_version || '1.0'),
        extensions: {
            ezimport: {
                source: fields.source || 'unknown',
                source_url: fields.source_url || '',
                imported_at: new Date().toISOString(),
            },
            ...(fields.extensions && typeof fields.extensions === 'object' ? fields.extensions : {}),
        },
    };

    if (fields.character_book && typeof fields.character_book === 'object') {
        data.character_book = fields.character_book;
    }

    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data,
        // Top-level V1 mirrors for maximum compatibility
        name,
        description,
        personality,
        scenario,
        first_mes,
        mes_example,
    };
}

export function normalizeRawCardObject(raw, source = 'unknown', sourceUrl = '') {
    const base = raw?.data && typeof raw.data === 'object' && raw.spec ? raw.data : (raw?.definition || raw?.node?.definition || raw?.node || raw || {});
    const node = raw?.node || raw || {};
    const book = base.character_book || base.embedded_lorebook || node.embedded_lorebook || null;

    let tags = [];
    if (Array.isArray(base.tags)) tags = base.tags;
    else if (Array.isArray(node.topics)) tags = node.topics;
    else if (typeof node.topics === 'string') {
        try { tags = JSON.parse(node.topics); } catch { tags = []; }
    }

    return buildV2Card({
        name: base.name || node.card_name || node.name || 'Imported Character',
        description: base.description || node.description || '',
        personality: base.personality || base.tavern_personality || '',
        scenario: base.scenario || '',
        first_mes: base.first_mes || base.first_message || '',
        mes_example: base.mes_example || base.example_dialogs || '',
        system_prompt: base.system_prompt || '',
        post_history_instructions: base.post_history_instructions || '',
        creator_notes: base.creator_notes || node.tagline || '',
        creator: base.creator || node.creator || '',
        alternate_greetings: base.alternate_greetings || [],
        tags,
        character_book: book,
        source,
        source_url: sourceUrl,
    });
}

export function parseJanitorCapturePayload(body, fallbackName = '', meta = null) {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const sysRaw = msgs
        .filter(m => m && m.role === 'system')
        .map(m => typeof m.content === 'string' ? m.content : '')
        .join('\n\n')
        .trim();
    const assistantMsg = msgs.find(m => m && m.role === 'assistant' && typeof m.content === 'string' && m.content.trim());
    const assistantRaw = assistantMsg ? assistantMsg.content.trim() : '';

    if (sysRaw.length <= 60 && !assistantRaw) {
        return { isPing: true };
    }

    const metaName = sanitizeCharName(meta?.name, '');
    const fbName = sanitizeCharName(fallbackName, '');
    let charName = (metaName && metaName !== 'JanitorAI Character') ? metaName : fbName;
    let persona = '';
    let scenario = '';
    let examples = '';
    let userPersonaRaw = '';
    let remainingSys = sysRaw;

    const personaRe = /<([^<>]{1,100}?)'s\s+Persona>([\s\S]*?)<\/\1's\s+Persona>/i;
    const pMatch = remainingSys.match(personaRe);
    if (pMatch) {
        const tagName = sanitizeCharName(pMatch[1], '');
        if (tagName && (!metaName || metaName === 'JanitorAI Character')) {
            charName = tagName;
        }
        persona = pMatch[2].trim();
        remainingSys = remainingSys.replace(pMatch[0], '');
    }

    const scenRe = /<Scenario>([\s\S]*?)<\/Scenario>/i;
    const sMatch = remainingSys.match(scenRe);
    if (sMatch) {
        scenario = sMatch[1].trim();
        remainingSys = remainingSys.replace(sMatch[0], '');
    }

    const exRe = /<example_dialogs>([\s\S]*?)<\/example_dialogs>/i;
    const eMatch = remainingSys.match(exRe);
    if (eMatch) {
        examples = eMatch[1].trim();
        remainingSys = remainingSys.replace(eMatch[0], '');
    }

    const upRe = /<UserPersona>([\s\S]*?)<\/UserPersona>/i;
    const uMatch = remainingSys.match(upRe);
    if (uMatch) {
        userPersonaRaw = uMatch[1].trim();
        remainingSys = remainingSys.replace(uMatch[0], '');
    }

    // Detect JanitorAI active user persona name to restore {{user}}
    let detectedUserName = '';
    const lastUser = [...msgs].reverse().find(m => m && m.role === 'user' && typeof m.content === 'string');
    if (lastUser) {
        const pm = lastUser.content.match(/^([^\n:]{2,40}):\s+/);
        if (pm) detectedUserName = pm[1].trim();
    }
    if (!detectedUserName && userPersonaRaw) {
        const firstLine = userPersonaRaw.split(/\r?\n/)[0].trim();
        const nm = firstLine.match(/^Name\s*:\s*([^\n,;]{2,40})/i);
        if (nm) detectedUserName = nm[1].trim();
        else if (firstLine.length >= 2 && firstLine.length <= 32 && !firstLine.includes(' ')) detectedUserName = firstLine;
    }

    const STOP_NAMES = new Set(['the', 'and', 'you', 'your', 'user', 'name', 'char', 'this', 'that', 'with', 'from', 'they', 'them', 'she', 'her', 'his', 'him']);
    const normalizeUser = (text) => {
        if (!text) return text;
        let out = String(text).replace(/__EZ_USER__/g, '{{user}}');
        if (!detectedUserName || detectedUserName.length < 2 || detectedUserName === '__EZ_USER__') return out;
        if (STOP_NAMES.has(detectedUserName.toLowerCase())) return out;
        const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExpLit(detectedUserName)}(?![A-Za-z0-9_])`, 'g');
        return out.replace(re, '{{user}}');
    };

    persona = normalizeUser(persona);
    scenario = normalizeUser(scenario);
    examples = normalizeUser(examples);
    const metaFirstMsg = typeof meta?.first_message === 'string' ? meta.first_message.trim() : '';
    const greeting = normalizeUser(assistantRaw || metaFirstMsg);
    const extraSys = normalizeUser(remainingSys.replace(/\n{3,}/g, '\n\n').trim());
    const altGreetings = Array.isArray(meta?.alternate_greetings)
        ? meta.alternate_greetings
            .map(g => normalizeUser(String(g || '').trim()))
            .filter(g => g && g !== greeting)
        : [];

    const finalName = charName || 'JanitorAI Character';
    const description = persona || normalizeUser(sysRaw);
    const creatorNotes = meta?.description_plain ? String(meta.description_plain).slice(0, 2000) : 'Imported from JanitorAI via ezimport.';
    const tags = Array.isArray(meta?.topics) ? meta.topics : ['JanitorAI'];

    const card = buildV2Card({
        name: finalName,
        description,
        personality: '',
        scenario,
        first_mes: greeting || `*${finalName} turns toward you.* "Hello, {{user}}."`,
        alternate_greetings: altGreetings,
        mes_example: examples,
        system_prompt: extraSys,
        creator_notes: creatorNotes,
        creator: meta?.creator || 'JanitorAI',
        tags,
        source: 'janitor-capture',
        source_url: meta?.janitor_url || '',
    });

    return {
        isPing: false,
        charName: finalName,
        detectedUserName: detectedUserName === '__EZ_USER__' ? '' : detectedUserName,
        persona,
        scenario,
        examples,
        greeting,
        alternateGreetings: altGreetings,
        extraSys,
        postHistory: '',
        card,
    };
}

export function parseSaucepanCapturePayload(body, fallbackName = '', meta = null) {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const firstNonSysIdx = msgs.findIndex(m => m && m.role !== 'system');
    const leadingSysMsgs = (firstNonSysIdx === -1 ? msgs : msgs.slice(0, firstNonSysIdx))
        .filter(m => m && m.role === 'system' && typeof m.content === 'string' && m.content.trim())
        .map(m => m.content.trim());
    const trailingSysMsgs = (firstNonSysIdx === -1 ? [] : msgs.slice(firstNonSysIdx))
        .filter(m => m && m.role === 'system' && typeof m.content === 'string' && m.content.trim())
        .map(m => m.content.trim());

    const sysRaw = leadingSysMsgs.join('\n\n').trim();
    const trailingRaw = trailingSysMsgs.join('\n\n').trim();
    const assistantMsg = msgs.find(m => m && m.role === 'assistant' && typeof m.content === 'string' && m.content.trim());
    const assistantRaw = assistantMsg ? assistantMsg.content.trim() : '';

    if (sysRaw.length <= 60 && trailingRaw.length <= 60 && !assistantRaw) {
        return { isPing: true };
    }

    const metaName = sanitizeCharName(meta?.name, '');
    const fbName = sanitizeCharName(fallbackName, '');
    let charName = (metaName && metaName !== 'Saucepan Companion') ? metaName : fbName;

    let persona = '';
    let personality = '';
    let scenario = '';
    let examples = '';
    let userPersonaRaw = '';
    let explicitSysPrompt = '';

    const extractTag = (src, regex) => {
        const m = src.match(regex);
        if (!m) return { matched: null, rest: src };
        return { matched: m, rest: src.replace(m[0], '') };
    };

    // Process leading system messages carefully so both character definition AND system prompt are preserved
    const cleanedLeadingBlocks = [];
    for (const block of leadingSysMsgs) {
        let rem = block;

        const p1 = extractTag(rem, /<([^<>]{1,100}?)'s\s+Persona>([\s\S]*?)<\/\1's\s+Persona>/i);
        if (p1.matched) {
            const tagName = sanitizeCharName(p1.matched[1], '');
            if (tagName && !charName) charName = tagName;
            persona = [persona, p1.matched[2].trim()].filter(Boolean).join('\n\n');
            rem = p1.rest;
        }

        for (const re of [
            /<character_description>([\s\S]*?)<\/character_description>/i,
            /<bot_description>([\s\S]*?)<\/bot_description>/i,
            /<character_persona>([\s\S]*?)<\/character_persona>/i,
            /<companion_description>([\s\S]*?)<\/companion_description>/i,
            /<persona>([\s\S]*?)<\/persona>/i,
        ]) {
            const m = extractTag(rem, re);
            if (m.matched) {
                persona = [persona, m.matched[1].trim()].filter(Boolean).join('\n\n');
                rem = m.rest;
            }
        }

        const persM = extractTag(rem, /<personality>([\s\S]*?)<\/personality>/i);
        if (persM.matched) {
            personality = [personality, persM.matched[1].trim()].filter(Boolean).join('\n\n');
            rem = persM.rest;
        }

        const scenM = extractTag(rem, /<scenario>([\s\S]*?)<\/scenario>/i);
        if (scenM.matched) {
            scenario = [scenario, scenM.matched[1].trim()].filter(Boolean).join('\n\n');
            rem = scenM.rest;
        }

        for (const re of [
            /<example_dialogs>([\s\S]*?)<\/example_dialogs>/i,
            /<example_messages>([\s\S]*?)<\/example_messages>/i,
            /<examples>([\s\S]*?)<\/examples>/i,
        ]) {
            const exM = extractTag(rem, re);
            if (exM.matched) {
                examples = [examples, exM.matched[1].trim()].filter(Boolean).join('\n\n');
                rem = exM.rest;
            }
        }

        for (const re of [
            /<user_persona>([\s\S]*?)<\/user_persona>/i,
            /<UserPersona>([\s\S]*?)<\/UserPersona>/i,
            /<user>([\s\S]*?)<\/user>/i,
        ]) {
            const uM = extractTag(rem, re);
            if (uM.matched) {
                userPersonaRaw = [userPersonaRaw, uM.matched[1].trim()].filter(Boolean).join('\n\n');
                rem = uM.rest;
            }
        }

        // Strip Saucepan's default "[ User Description ]" / "[ User Persona ]" section (and extract user name for {{user}} restoration)
        const bracketUserRe = /(?:^|\r?\n)\s*(?:\[\s*User\s+(?:Description|Persona|Info|Profile)\s*\]|#{1,4}\s*User\s+(?:Description|Persona|Info|Profile))\s*\r?\n([\s\S]*?)(?=(?:\r?\n\s*(?:\[[^\]\n]{2,60}\]|#{1,4}\s+\S|<[A-Za-z][^>\n]{1,60}>))|$)/gi;
        rem = rem.replace(bracketUserRe, (_full, bodyText) => {
            const cleanedBody = String(bodyText || '').trim();
            if (cleanedBody) {
                userPersonaRaw = [userPersonaRaw, cleanedBody].filter(Boolean).join('\n\n');
            }
            return '\n';
        });

        for (const re of [
            /<system_prompt>([\s\S]*?)<\/system_prompt>/i,
            /<system_instructions>([\s\S]*?)<\/system_instructions>/i,
            /<instructions>([\s\S]*?)<\/instructions>/i,
        ]) {
            const spM = extractTag(rem, re);
            if (spM.matched) {
                explicitSysPrompt = [explicitSysPrompt, spM.matched[1].trim()].filter(Boolean).join('\n\n');
                rem = spM.rest;
            }
        }

        const cleaned = rem.replace(/\n{3,}/g, '\n\n').trim();
        if (cleaned) cleanedLeadingBlocks.push(cleaned);
    }

    // Detect user persona name so we can restore {{user}} placeholders cleanly
    let detectedUserName = '';
    if (userPersonaRaw) {
        const lines = userPersonaRaw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        for (const line of lines) {
            const nm = line.match(/^Name\s*:\s*([^\n,;]{2,40})/i);
            if (nm) {
                detectedUserName = nm[1].trim();
                break;
            }
        }
        if (!detectedUserName && lines[0] && lines[0].length >= 2 && lines[0].length <= 32 && !lines[0].includes(' ')) {
            detectedUserName = lines[0];
        }
    }
    if (!detectedUserName) {
        const lastUser = [...msgs].reverse().find(m => m && m.role === 'user' && typeof m.content === 'string');
        if (lastUser) {
            const pm = lastUser.content.match(/^([^\n:]{2,40}):\s+/);
            if (pm) detectedUserName = pm[1].trim();
        }
    }

    const STOP_NAMES = new Set(['the', 'and', 'you', 'your', 'user', 'name', 'char', 'this', 'that', 'with', 'from', 'they', 'them', 'she', 'her', 'his', 'him']);
    const normalizeUser = (text) => {
        if (!text || !detectedUserName || detectedUserName.length < 2) return text;
        if (STOP_NAMES.has(detectedUserName.toLowerCase())) return text;
        const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExpLit(detectedUserName)}(?![A-Za-z0-9_])`, 'gi');
        return text.replace(re, '{{user}}');
    };

    // Determine description vs system_prompt without losing a single line of prompt data
    let description = '';
    let extraSys = '';
    if (persona) {
        description = persona;
        extraSys = [explicitSysPrompt, ...cleanedLeadingBlocks].filter(Boolean).join('\n\n').trim();
    } else if (cleanedLeadingBlocks.length >= 2) {
        // Saucepan often sends a platform/roleplay system prompt as system[0] and companion definition in system[1..]
        const firstBlock = cleanedLeadingBlocks[0];
        const restBlocks = cleanedLeadingBlocks.slice(1).join('\n\n').trim();
        if (restBlocks.length >= 40) {
            description = restBlocks;
            extraSys = [explicitSysPrompt, firstBlock].filter(Boolean).join('\n\n').trim();
        } else {
            description = cleanedLeadingBlocks.join('\n\n').trim();
            extraSys = explicitSysPrompt;
        }
    } else {
        description = cleanedLeadingBlocks.join('\n\n').trim();
        extraSys = explicitSysPrompt;
    }

    // Also include site-scraped description if captured description is somehow empty
    const siteDesc = String(meta?.description_plain || '').trim();
    if (!description && siteDesc) {
        description = siteDesc;
    }

    // Append site-scraped system prompt note if provided and not already present
    const siteSysPrompt = String(meta?.system_prompt || '').trim();
    if (siteSysPrompt && !extraSys.includes(siteSysPrompt)) {
        extraSys = [extraSys, siteSysPrompt].filter(Boolean).join('\n\n').trim();
    }

    description = normalizeUser(description);
    personality = normalizeUser(personality);
    scenario = normalizeUser(scenario);
    examples = normalizeUser(examples);
    extraSys = normalizeUser(extraSys);
    const postHistory = normalizeUser(trailingRaw);
    const greeting = normalizeUser(assistantRaw);

    const finalName = charName || 'Saucepan Companion';
    const creatorNotes = siteDesc
        ? siteDesc.slice(0, 6000)
        : 'Imported from Saucepan.ai via ezimport.';
    const tags = Array.isArray(meta?.topics) && meta.topics.length ? meta.topics : ['Saucepan.ai'];
    const alternateGreetings = Array.isArray(meta?.alternate_greetings) ? meta.alternate_greetings : [];

    const card = buildV2Card({
        name: finalName,
        description,
        personality,
        scenario,
        first_mes: greeting || `*${finalName} turns toward you.* "Hello, {{user}}."`,
        mes_example: examples,
        system_prompt: extraSys,
        post_history_instructions: postHistory,
        creator_notes: creatorNotes,
        creator: meta?.creator || 'Saucepan.ai',
        alternate_greetings: alternateGreetings,
        tags,
        source: 'saucepan-capture',
        source_url: meta?.saucepan_url || '',
    });

    return {
        isPing: false,
        charName: finalName,
        detectedUserName,
        persona: description,
        personality,
        scenario,
        examples,
        greeting,
        extraSys,
        postHistory,
        card,
    };
}

/**
 * Create a minimal valid 1x1 dark-indigo PNG buffer (used as fallback if no avatar is available).
 */
export function createMinimalPng() {
    // 1x1 solid #3b3d6b RGBA PNG (base64)
    return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
    );
}

function makeChunk(type, dataBuf) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const crcInput = Buffer.concat([typeBuf, dataBuf]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

export function extractCharaFromPng(pngBuf) {
    const buf = Buffer.isBuffer(pngBuf) ? pngBuf : Buffer.from(pngBuf);
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
        throw new Error('Not a valid PNG buffer');
    }
    let offset = 8;
    let charaBase64 = null;
    while (offset + 8 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + len;
        if (dataEnd + 4 > buf.length) break;
        if (type === 'tEXt') {
            const chunkData = buf.subarray(dataStart, dataEnd);
            const nulIdx = chunkData.indexOf(0);
            if (nulIdx > 0) {
                const key = chunkData.subarray(0, nulIdx).toString('latin1');
                if (key === 'chara' || key === 'ccv3') {
                    charaBase64 = chunkData.subarray(nulIdx + 1).toString('latin1');
                    if (key === 'chara') break;
                }
            }
        }
        offset = dataEnd + 4;
    }
    if (!charaBase64) {
        throw new Error('No chara metadata chunk found in PNG');
    }
    const jsonStr = Buffer.from(charaBase64, 'base64').toString('utf8');
    return JSON.parse(jsonStr);
}

export function embedCharaIntoPng(pngBuf, cardObj) {
    const buf = Buffer.isBuffer(pngBuf) ? pngBuf : Buffer.from(pngBuf);
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
        throw new Error('Not a valid PNG buffer');
    }
    const b64 = Buffer.from(JSON.stringify(cardObj), 'utf8').toString('base64');
    const textData = Buffer.concat([Buffer.from('chara', 'latin1'), Buffer.from([0]), Buffer.from(b64, 'latin1')]);
    const charaChunk = makeChunk('tEXt', textData);

    const outParts = [PNG_SIG];
    let offset = 8;
    let inserted = false;
    while (offset + 8 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
        const chunkEnd = offset + 12 + len;
        if (chunkEnd > buf.length) break;

        // Strip any existing chara/ccv3 tEXt chunk to avoid duplicates
        let skip = false;
        if (type === 'tEXt') {
            const chunkData = buf.subarray(offset + 8, offset + 8 + len);
            const nulIdx = chunkData.indexOf(0);
            if (nulIdx > 0) {
                const key = chunkData.subarray(0, nulIdx).toString('latin1');
                if (key === 'chara' || key === 'ccv3') skip = true;
            }
        }

        if (type === 'IEND' && !inserted) {
            outParts.push(charaChunk);
            inserted = true;
        }
        if (!skip) {
            outParts.push(buf.subarray(offset, chunkEnd));
        }
        offset = chunkEnd;
    }
    if (!inserted) outParts.push(charaChunk);
    return Buffer.concat(outParts);
}
