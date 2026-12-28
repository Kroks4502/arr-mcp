import { torrentFile } from './torrentFile.ts';

const MAX_BYTES = 1024 * 1024;
// This deliberately is not an arbitrary URL fetch or an indexer proxy. Only
// public ISO torrent files from Debian's official CD image server are accepted;
// no redirects, credentials, query strings, local hosts or tracker pages.
const DEBIAN_TORRENT = /^https:\/\/cdimage\.debian\.org\/debian-cd\/(?:current|\d+\.\d+\.\d+)\/[a-z0-9-]+\/bt-(?:cd|dvd|bd|hybrid)\/debian-[a-zA-Z0-9._-]+\.iso\.torrent$/;

export async function fetchOfficialTorrent(url: string, fetchImpl: typeof fetch = fetch): Promise<ReturnType<typeof torrentFile>> {
    if (url.trim() !== url || !DEBIAN_TORRENT.test(url)) throw new Error('Only official Debian CD image .iso.torrent URLs are supported.');
    const res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok || res.body === null || Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
        await res.body?.cancel();
        throw new Error('Official torrent file unavailable or exceeds 1 MiB.');
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            const chunk: unknown = next.value;
            if (!(chunk instanceof Uint8Array)) throw new Error('Invalid official torrent response.');
            size += chunk.length;
            if (size > MAX_BYTES) throw new Error('Official torrent file exceeds 1 MiB.');
            chunks.push(chunk);
        }
    } finally {
        await reader.cancel();
    }
    return torrentFile(Buffer.concat(chunks).toString('base64'));
}
