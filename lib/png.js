/**
 * Browser-side PNG Character Card V2 builder (converts any image to PNG via canvas & embeds `chara` tEXt chunk).
 */

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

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

function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function uint32BE(val) {
    return new Uint8Array([(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]);
}

function readUint32BE(bytes, offset) {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function concatBytes(parts) {
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

function base64ToUint8Array(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function makeTextChunk(keyword, valueAscii) {
    const typeBytes = new TextEncoder().encode('tEXt');
    const keyBytes = new TextEncoder().encode(keyword);
    const valBytes = new TextEncoder().encode(valueAscii);
    const data = concatBytes([keyBytes, new Uint8Array([0]), valBytes]);
    const crc = crc32(concatBytes([typeBytes, data]));
    return concatBytes([uint32BE(data.length), typeBytes, data, uint32BE(crc)]);
}

export function embedCharaInPngBytes(pngBytes, cardObj) {
    const b64 = utf8ToBase64(JSON.stringify(cardObj));
    const charaChunk = makeTextChunk('chara', b64);
    const parts = [PNG_SIG];
    let offset = 8;
    let inserted = false;

    while (offset + 8 <= pngBytes.length) {
        const len = readUint32BE(pngBytes, offset);
        const type = String.fromCharCode(
            pngBytes[offset + 4], pngBytes[offset + 5], pngBytes[offset + 6], pngBytes[offset + 7]
        );
        const chunkEnd = offset + 12 + len;
        if (chunkEnd > pngBytes.length) break;

        let skip = false;
        if (type === 'tEXt') {
            const dataSlice = pngBytes.subarray(offset + 8, offset + 8 + len);
            const nul = dataSlice.indexOf(0);
            if (nul > 0) {
                const key = String.fromCharCode(...dataSlice.subarray(0, nul));
                if (key === 'chara' || key === 'ccv3') skip = true;
            }
        }

        if (type === 'IEND' && !inserted) {
            parts.push(charaChunk);
            inserted = true;
        }
        if (!skip) parts.push(pngBytes.subarray(offset, chunkEnd));
        offset = chunkEnd;
    }
    if (!inserted) parts.push(charaChunk);
    return concatBytes(parts);
}

async function renderFallbackAvatarPng(name) {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 560;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 400, 560);
    grad.addColorStop(0, '#312e81');
    grad.addColorStop(1, '#1e1b4b');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 400, 560);

    const initials = String(name || 'AI')
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map(w => w[0] || '')
        .join('')
        .toUpperCase() || 'AI';

    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    ctx.beginPath();
    ctx.arc(200, 240, 96, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#e0e7ff';
    ctx.font = 'bold 78px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(initials, 200, 244);

    ctx.fillStyle = 'rgba(224,231,255,0.8)';
    ctx.font = '600 22px sans-serif';
    ctx.fillText(String(name || 'Character').slice(0, 26), 200, 400);

    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    return new Uint8Array(await blob.arrayBuffer());
}

async function imageUrlToPngBytes(proxyUrl, fallbackName) {
    try {
        const res = await fetch(proxyUrl);
        if (!res.ok) throw new Error('Avatar HTTP ' + res.status);
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        const maxDim = 1024;
        const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
        canvas.width = Math.max(1, Math.round(bmp.width * scale));
        canvas.height = Math.max(1, Math.round(bmp.height * scale));
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
        bmp.close();
        const pngBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        return new Uint8Array(await pngBlob.arrayBuffer());
    } catch {
        return await renderFallbackAvatarPng(fallbackName);
    }
}

export async function buildCardPngFile({ card, pngBase64 = '', avatarUrl = '' }) {
    const safeName = String(card?.data?.name || card?.name || 'character')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || 'character';

    let finalBytes;
    if (pngBase64) {
        finalBytes = base64ToUint8Array(pngBase64);
    } else {
        const basePng = avatarUrl
            ? await imageUrlToPngBytes(`/api/plugins/ezimport/avatar?url=${encodeURIComponent(avatarUrl)}`, card?.data?.name)
            : await renderFallbackAvatarPng(card?.data?.name);
        finalBytes = embedCharaInPngBytes(basePng, card);
    }

    return new File([finalBytes], `${safeName}.png`, { type: 'image/png' });
}
