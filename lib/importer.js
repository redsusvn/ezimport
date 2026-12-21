/**
 * Imports a Character Card V2 directly into SillyTavern via /api/characters/import
 * and optionally opens the chat immediately.
 */

import { buildCardPngFile } from './png.js';

export async function importCardToSillyTavern({ card, pngBase64 = '', avatarUrl = '', openChat = true }) {
    const ctx = SillyTavern.getContext();
    const file = await buildCardPngFile({ card, pngBase64, avatarUrl });

    const formData = new FormData();
    formData.append('avatar', file);
    formData.append('file_type', 'png');
    formData.append('user_name', ctx.name1 || 'User');

    const res = await fetch('/api/characters/import', {
        method: 'POST',
        body: formData,
        headers: ctx.getRequestHeaders({ omitContentType: true }),
        cache: 'no-cache',
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Import failed (HTTP ${res.status}${errText ? ': ' + errText.slice(0, 140) : ''})`);
    }
    const data = await res.json();
    if (data.error) {
        throw new Error(data.error);
    }

    await ctx.getCharacters();

    const targetAvatar = `${data.file_name}.png`;
    if (openChat && Array.isArray(ctx.characters)) {
        const chid = ctx.characters.findIndex(c => c.avatar === targetAvatar);
        if (chid !== -1 && typeof ctx.selectCharacterById === 'function') {
            await ctx.selectCharacterById(String(chid));
        }
    }

    return {
        fileName: data.file_name,
        avatar: targetAvatar,
        name: card?.data?.name || card?.name || data.file_name,
    };
}
