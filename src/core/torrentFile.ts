import { createHash } from 'node:crypto';

// 1 MiB after decoding, below the MCP JSON request limit even in base64.
export const MAX_TORRENT_BASE64 = 4 * Math.ceil(1024 * 1024 / 3);

type Value = Buffer | number | Value[] | Map<string, Value>;
const invalid = (): never => { throw new Error('Expected a valid base64-encoded BitTorrent v1 metainfo file, at most 1 MiB.'); };

export function torrentFile(encoded: string) {
    if (encoded.length > MAX_TORRENT_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) invalid();
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > 1024 * 1024 || bytes.toString('base64') !== encoded) invalid();
    let pos = 0;
    let nodes = 0;
    let infoRange: [number, number] | undefined;

    const parse = (depth: number): Value => {
        if (depth > 64 || ++nodes > 100_000 || pos >= bytes.length) return invalid();
        const marker = bytes[pos];
        if (marker === 0x69) {
            const end = bytes.indexOf(0x65, ++pos);
            if (end < 0 || end - pos > 20) return invalid();
            const raw = bytes.toString('latin1', pos, end);
            pos = end + 1;
            const value = Number(raw);
            if (!/^(?:0|-?[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(value)) return invalid();
            return value;
        }
        if (marker === 0x6c || marker === 0x64) {
            pos++;
            if (marker === 0x6c) {
                const list: Value[] = [];
                while (bytes[pos] !== 0x65) list.push(parse(depth + 1));
                pos++;
                return list;
            }
            const dict = new Map<string, Value>();
            while (bytes[pos] !== 0x65) {
                const key = parse(depth + 1);
                if (!Buffer.isBuffer(key)) return invalid();
                const name = key.toString('latin1');
                if (dict.has(name)) return invalid();
                const start = pos;
                const value = parse(depth + 1);
                if (depth === 0 && name === 'info') infoRange = [start, pos];
                dict.set(name, value);
            }
            pos++;
            return dict;
        }
        const colon = bytes.indexOf(0x3a, pos);
        if (colon < 0 || colon - pos > 8) return invalid();
        const lengthText = bytes.toString('latin1', pos, colon);
        if (!/^(?:0|[1-9][0-9]*)$/.test(lengthText)) return invalid();
        const length = Number(lengthText);
        pos = colon + 1;
        if (pos + length > bytes.length) return invalid();
        const value = bytes.subarray(pos, pos + length);
        pos += length;
        return value;
    };

    const root = parse(0);
    if (!(root instanceof Map) || pos !== bytes.length || infoRange === undefined) return invalid();
    const info = root.get('info');
    if (!(info instanceof Map)) return invalid();
    const pieces = info.get('pieces');
    const name = info.get('name.utf-8') ?? info.get('name');
    const pieceLength = info.get('piece length');
    if (!Buffer.isBuffer(pieces) || pieces.length % 20 !== 0 || !Buffer.isBuffer(name) || name.length === 0 ||
        typeof pieceLength !== 'number' || pieceLength <= 0) return invalid();

    const safeComponent = (value: Value | undefined): value is Buffer =>
        Buffer.isBuffer(value) && value.length > 0 && !value.includes(0) && !/[\\/:]/.test(value.toString('utf8')) &&
        !['.', '..'].includes(value.toString('utf8'));
    if (!safeComponent(name) || !safeComponent(info.get('name'))) invalid();
    const length = info.get('length');
    const files = info.get('files');
    let total = 0;
    if (typeof length === 'number' && length >= 0 && files === undefined) total = length;
    else if (length === undefined && Array.isArray(files) && files.length > 0) {
        for (const file of files) {
            if (!(file instanceof Map)) return invalid();
            const size = file.get('length');
            const path = file.get('path');
            const utf8 = file.get('path.utf-8');
            if (typeof size !== 'number' || size < 0 || !Array.isArray(path) || path.length === 0 ||
                !path.every(safeComponent) || (utf8 !== undefined && (!Array.isArray(utf8) || utf8.length === 0 || !utf8.every(safeComponent)))) return invalid();
            total += size;
            if (!Number.isSafeInteger(total)) invalid();
        }
    } else invalid();
    if (pieces.length / 20 !== Math.ceil(total / pieceLength)) invalid();

    const hosts = new Set<string>();
    const collect = (value: Value | undefined): void => {
        if (Array.isArray(value)) { for (const entry of value) collect(entry); }
        else if (Buffer.isBuffer(value)) {
            const url = value.toString('utf8');
            if (URL.canParse(url)) {
                const host = new URL(url).host;
                if (host !== '') {
                    hosts.add(host);
                    if (hosts.size > 50) invalid();
                }
            }
        }
    };
    for (const key of ['announce', 'announce-list', 'url-list', 'httpseeds']) collect(root.get(key));

    return {
        bytes,
        hash: createHash('sha1').update(bytes.subarray(...infoRange)).digest('hex'),
        // Bind the entire file, since announce and web seed URLs are not part of the info hash.
        digest: createHash('sha256').update(bytes).digest('hex'),
        name: name.toString('utf8'),
        hosts: [...hosts]
    };
}
