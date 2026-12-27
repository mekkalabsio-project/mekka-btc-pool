import { parsePortList, PayoutMode } from '../types/payout-mode';

export const RENTAL_DEFAULT_START_DIFFICULTY = 1_048_576;
export const RENTAL_MIN_ALLOWED_DIFFICULTY = 500_000;
export const RENTAL_DEFAULT_MAX_DIFFICULTY = 2 ** 36;
export const RENTAL_DIFFICULTY_GRACE_MS = 10_000;

type Env = Record<string, string | undefined>;

export interface RentalDifficultyConfig {
    startDifficulty: number;
    minDifficulty: number;
    maxDifficulty: number;
    targetShareSeconds: number;
}

export interface RentalListener {
    port: number;
    payoutMode: PayoutMode;
    config: RentalDifficultyConfig;
}

function readNumber(
    env: Env,
    key: string,
    fallback: number,
    min: number,
    max: number,
): number {
    const raw = env[key]?.trim();
    if (!raw) {
        return fallback;
    }
    const value = Number(raw);
    if (
        !/^[0-9]+(?:\.[0-9]+)?$/.test(raw) ||
        !Number.isFinite(value) ||
        value < min ||
        value > max
    ) {
        throw new Error(
            `Invalid ${key}: expected a number between ${min} and ${max}`,
        );
    }
    return value;
}

export function parseRentalDifficultyConfig(
    env: Env = process.env,
): RentalDifficultyConfig {
    const startDifficulty = readNumber(
        env,
        'RENTAL_STRATUM_START_DIFFICULTY',
        RENTAL_DEFAULT_START_DIFFICULTY,
        RENTAL_MIN_ALLOWED_DIFFICULTY,
        2 ** 40,
    );
    const minDifficulty = readNumber(
        env,
        'RENTAL_STRATUM_MIN_DIFFICULTY',
        RENTAL_DEFAULT_START_DIFFICULTY,
        RENTAL_MIN_ALLOWED_DIFFICULTY,
        2 ** 40,
    );
    const maxDifficulty = readNumber(
        env,
        'RENTAL_STRATUM_MAX_DIFFICULTY',
        RENTAL_DEFAULT_MAX_DIFFICULTY,
        RENTAL_MIN_ALLOWED_DIFFICULTY,
        2 ** 40,
    );
    const targetShareSeconds = readNumber(
        env,
        'RENTAL_STRATUM_TARGET_SHARE_SECONDS',
        30,
        5,
        300,
    );
    if (minDifficulty > startDifficulty || startDifficulty > maxDifficulty) {
        throw new Error(
            'Rental difficulty must satisfy minimum <= starting difficulty <= maximum',
        );
    }
    return {
        startDifficulty,
        minDifficulty,
        maxDifficulty,
        targetShareSeconds,
    };
}

export function parseRentalListeners(env: Env = process.env): RentalListener[] {
    const entries: [string, PayoutMode][] = [
        ['RENTAL_SOLO_STRATUM_PORT', 'solo'],
        ['RENTAL_PPLNS_STRATUM_PORT', 'pplns'],
    ];
    const enabled = entries.filter(([key]) => (env[key]?.trim() ?? '') !== '');
    if (enabled.length === 0) {
        return [];
    }

    const config = parseRentalDifficultyConfig(env);
    const reserved = new Map<number, string>();
    // The internal HTTP API listens on 3334. Never publish it as a rental Stratum port.
    reserved.set(3334, 'internal API');
    for (const key of ['API_PORT', 'API_PUBLIC_PORT']) {
        for (const port of parsePortList(env[key])) {
            if (!reserved.has(port)) {
                reserved.set(port, key);
            }
        }
    }
    for (const key of [
        'STRATUM_PORTS',
        'PPLNS_STRATUM_PORTS',
        'SECURE_STRATUM_PORTS',
        'PPLNS_SECURE_STRATUM_PORTS',
        'STRATUM_V2_PORTS',
        'PPLNS_STRATUM_V2_PORTS',
        'SV2_JDP_PORTS',
        'PPLNS_SV2_JDP_PORTS',
        'SV2_TDP_PORTS',
        'PPLNS_SV2_TDP_PORTS',
        'DATUM_PORTS',
        'PPLNS_DATUM_PORTS',
    ]) {
        if (
            (key === 'SECURE_STRATUM_PORTS' ||
                key === 'PPLNS_SECURE_STRATUM_PORTS') &&
            env.STRATUM_SECURE?.toLowerCase() !== 'true'
        ) {
            continue;
        }
        for (const port of parsePortList(env[key])) {
            reserved.set(port, key);
        }
    }

    const listeners: RentalListener[] = [];
    for (const [key, payoutMode] of enabled) {
        const raw = env[key].trim();
        const port = Number(raw);
        if (
            !/^[0-9]+$/.test(raw) ||
            !Number.isInteger(port) ||
            port < 1 ||
            port > 65535
        ) {
            throw new Error(`Invalid ${key}: expected a single TCP port`);
        }
        const conflict = reserved.get(port);
        if (conflict != null) {
            throw new Error(`${key} port ${port} conflicts with ${conflict}`);
        }
        reserved.set(port, key);
        listeners.push({ port, payoutMode, config });
    }
    return listeners;
}

export function clampRentalDifficulty(
    difficulty: number,
    config: RentalDifficultyConfig,
): number {
    if (!Number.isFinite(difficulty)) {
        return difficulty === Number.POSITIVE_INFINITY
            ? config.maxDifficulty
            : config.minDifficulty;
    }
    return Math.min(
        config.maxDifficulty,
        Math.max(config.minDifficulty, difficulty),
    );
}

/** Per-connection rental vardiff. Work is aggregated, so memory stays constant. */
export class RentalVardiff {
    private windowStart: number;
    private work = 0;
    private shares = 0;
    private lastChange: number;

    constructor(
        private readonly config: RentalDifficultyConfig,
        now = Date.now(),
    ) {
        this.windowStart = now;
        this.lastChange = now;
    }

    public reset(now = Date.now()): void {
        this.windowStart = now;
        this.work = 0;
        this.shares = 0;
        this.lastChange = now;
    }

    /** Returns a higher difficulty immediately when a burst is detected. */
    public recordShare(
        difficulty: number,
        current: number,
        now = Date.now(),
    ): number | null {
        this.work += difficulty;
        this.shares++;
        if (this.shares < 4 || current >= this.config.maxDifficulty) {
            return null;
        }
        const elapsed = Math.max((now - this.windowStart) / 1000, 0.001);
        const target = (this.work / elapsed) * this.config.targetShareSeconds;
        if (target <= current * 2) {
            return null;
        }
        // Limit repeated jumps unless the observed rate is still extreme.
        if (now - this.lastChange < 2000 && target < current * 4) {
            return null;
        }
        const rounded = 2 ** Math.ceil(Math.log2(target));
        const next = clampRentalDifficulty(rounded, this.config);
        return next > current ? next : null;
    }

    /** Lower difficulty gradually after at least five minutes of slower mining. */
    public checkDecrease(current: number, now = Date.now()): number | null {
        const elapsedMs = now - this.windowStart;
        if (elapsedMs < 300_000 || now - this.lastChange < 300_000) {
            return null;
        }
        const target =
            (this.work / (elapsedMs / 1000)) * this.config.targetShareSeconds;
        if (target < current / 2 && current > this.config.minDifficulty) {
            const half = current / 2;
            const desired =
                target > 0
                    ? 2 ** Math.floor(Math.log2(target))
                    : this.config.minDifficulty;
            return clampRentalDifficulty(Math.max(half, desired), this.config);
        }
        // Start a fresh observation window without treating this as a difficulty change.
        this.windowStart = now;
        this.work = 0;
        this.shares = 0;
        return null;
    }
}

export class RentalTokenBucket {
    private tokens: number;
    private updatedAt: number;

    constructor(
        private readonly capacity: number,
        private readonly refillPerSecond: number,
        now = Date.now(),
    ) {
        this.tokens = capacity;
        this.updatedAt = now;
    }

    public take(now = Date.now()): boolean {
        if (now > this.updatedAt) {
            this.tokens = Math.min(
                this.capacity,
                this.tokens +
                    ((now - this.updatedAt) / 1000) * this.refillPerSecond,
            );
            this.updatedAt = now;
        }
        return this.consume();
    }

    private consume(): boolean {
        if (this.tokens < 1) {
            return false;
        }
        this.tokens -= 1;
        return true;
    }
}

/** Shared by all rental connections in one Stratum worker process. */
export const rentalWorkerMessageBucket = new RentalTokenBucket(1000, 200);
