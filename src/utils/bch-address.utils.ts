/**
 * Bitcoin Cash support for the MekkaHash pool.
 *
 * Enabled only when COIN=BCH. When COIN is unset or BTC, every function keeps
 * the existing Bitcoin behaviour.
 *
 * CashAddr decoding follows the CashAddr specification:
 * https://github.com/bitcoincashorg/bitcoincash.org/blob/master/spec/cashaddr.md
 */

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

const CHARSET_MAP: Record<string, number> = {};
for (let i = 0; i < CHARSET.length; i++) {
    CHARSET_MAP[CHARSET[i]] = i;
}

export type BchNetworkName = 'mainnet' | 'testnet' | 'regtest';

export interface CashAddrInfo {
    /** Lowercase CashAddr including its prefix. */
    canonical: string;
    prefix: string;
    /** 0 = P2PKH, 1 = P2SH. Token-aware types are rejected. */
    type: 0 | 1;
    hash: Buffer;
}

export function isBch(env: NodeJS.ProcessEnv = process.env): boolean {
    return (env.COIN ?? 'BTC').trim().toUpperCase() === 'BCH';
}

export function bchNetworkPrefix(network: string | undefined): string {
    if (network === 'mainnet') return 'bitcoincash';
    if (network === 'testnet') return 'bchtest';
    if (network === 'regtest') return 'bchreg';
    throw new Error('Invalid NETWORK configuration for BCH');
}

function polymod(values: number[]): bigint {
    let c = 1n;
    for (const d of values) {
        const c0 = c >> 35n;
        c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
        if (c0 & 0x01n) c ^= 0x98f2bc8e61n;
        if (c0 & 0x02n) c ^= 0x79b76d99e2n;
        if (c0 & 0x04n) c ^= 0xf33e5fb3c4n;
        if (c0 & 0x08n) c ^= 0xae2eabe2a8n;
        if (c0 & 0x10n) c ^= 0x1e4f43e470n;
    }
    return c ^ 1n;
}

function prefixExpand(prefix: string): number[] {
    const out: number[] = [];
    for (let i = 0; i < prefix.length; i++) {
        out.push(prefix.charCodeAt(i) & 0x1f);
    }
    out.push(0);
    return out;
}

function convertBits(data: number[], from: number, to: number, pad: boolean): number[] | null {
    let acc = 0;
    let bits = 0;
    const out: number[] = [];
    const maxv = (1 << to) - 1;
    for (const value of data) {
        if (value < 0 || value >> from !== 0) return null;
        acc = (acc << from) | value;
        bits += from;
        while (bits >= to) {
            bits -= to;
            out.push((acc >> bits) & maxv);
        }
    }
    if (pad) {
        if (bits > 0) out.push((acc << (to - bits)) & maxv);
    } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
        return null;
    }
    return out;
}

const HASH_SIZE_BY_BITS = [20, 24, 28, 32, 40, 48, 56, 64];

/**
 * Decode and validate a CashAddr.
 *
 * Accepted prefixes: the prefix of the configured BCH network, plus
 * "bitcoincash" (requested so a mainnet-style prefix is recognised and checked).
 * A missing prefix is treated as the configured network prefix.
 * Mixed case is rejected. Legacy Base58 and Bitcoin bech32 addresses are rejected.
 */
export function decodeCashAddr(
    address: string,
    network: string | undefined,
): CashAddrInfo {
    if (typeof address !== 'string' || address.length === 0 || address.length > 128) {
        throw new Error('Invalid CashAddr');
    }
    if (address !== address.toLowerCase() && address !== address.toUpperCase()) {
        throw new Error('CashAddr must not mix upper and lower case');
    }
    const lower = address.toLowerCase();
    const expectedPrefix = bchNetworkPrefix(network);

    let prefix = expectedPrefix;
    let payload = lower;
    const colon = lower.indexOf(':');
    if (colon >= 0) {
        if (lower.indexOf(':', colon + 1) >= 0) {
            throw new Error('CashAddr has more than one prefix separator');
        }
        prefix = lower.slice(0, colon);
        payload = lower.slice(colon + 1);
        const allowed = new Set([expectedPrefix, 'bitcoincash']);
        if (!allowed.has(prefix)) {
            throw new Error('CashAddr prefix does not match this BCH network');
        }
    }
    if (payload.length < 8) {
        throw new Error('Invalid CashAddr');
    }
    const values: number[] = [];
    for (const ch of payload) {
        const v = CHARSET_MAP[ch];
        if (v === undefined) {
            throw new Error('CashAddr contains an invalid character');
        }
        values.push(v);
    }
    if (polymod(prefixExpand(prefix).concat(values)) !== 0n) {
        throw new Error('CashAddr checksum failed');
    }
    const data = values.slice(0, -8);
    const decoded = convertBits(data, 5, 8, false);
    if (decoded == null || decoded.length < 1) {
        throw new Error('Invalid CashAddr payload');
    }
    const version = decoded[0];
    if ((version & 0x80) !== 0) {
        throw new Error('CashAddr reserved bit is set');
    }
    const type = (version >> 3) & 0x0f;
    const sizeBits = version & 0x07;
    const hashSize = HASH_SIZE_BY_BITS[sizeBits];
    const hash = Buffer.from(decoded.slice(1));
    if (hash.length !== hashSize) {
        throw new Error('CashAddr hash length does not match its version');
    }
    if (type !== 0 && type !== 1) {
        throw new Error('Token-aware CashAddr types are not accepted for pool payouts');
    }
    if (type === 0 && hash.length !== 20) {
        throw new Error('P2PKH CashAddr must contain a 20-byte hash');
    }
    if (type === 1 && hash.length !== 20 && hash.length !== 32) {
        throw new Error('P2SH CashAddr must contain a 20-byte or 32-byte hash');
    }
    return {
        canonical: prefix + ':' + payload,
        prefix,
        type: type as 0 | 1,
        hash,
    };
}

export function isValidCashAddr(address: string, network: string | undefined): boolean {
    try {
        decodeCashAddr(address, network);
        return true;
    } catch {
        return false;
    }
}

/** Locking script for a validated CashAddr. */
export function cashAddrOutputScript(address: string, network: string | undefined): Buffer {
    const info = decodeCashAddr(address, network);
    if (info.type === 0) {
        return Buffer.concat([
            Buffer.from([0x76, 0xa9, 0x14]),
            info.hash,
            Buffer.from([0x88, 0xac]),
        ]);
    }
    if (info.hash.length === 20) {
        return Buffer.concat([
            Buffer.from([0xa9, 0x14]),
            info.hash,
            Buffer.from([0x87]),
        ]);
    }
    // P2SH32: OP_HASH256 <32 bytes> OP_EQUAL
    return Buffer.concat([
        Buffer.from([0xaa, 0x20]),
        info.hash,
        Buffer.from([0x87]),
    ]);
}

export function canonicalCashAddr(address: string, network: string | undefined): string {
    return decodeCashAddr(address, network).canonical;
}
