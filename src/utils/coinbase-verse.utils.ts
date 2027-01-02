import { parsePortList } from '../types/payout-mode';
import {
  SV2_EXTENDED_TOTAL_EXTRANONCE_SIZE_BYTES,
  TOTAL_EXTRANONCE_SIZE_BYTES,
} from '../models/stratum.constants';

const DEFAULT_POOL_TAG = 'Public-Pool';
const MAX_SCRIPTSIG_BYTES = 100;
// Current mainnet heights use four bytes. Keep the same budget for smaller
// regtest heights, and reduce it if a future height needs more space.
const MAINNET_HEIGHT_BYTES = 4;

type Environment = Record<string, string | undefined>;

type ParsedConfig = {
  key: string;
  poolTag: string;
  verses: { index: number; text: string }[] | null;
  rotations: Map<number, Buffer[]>;
  warned: Set<string>;
};

let cached: ParsedConfig | null = null;

function readEnvironment(): Environment {
  return {
    POOL_TAG: process.env.POOL_TAG ?? '',
    COINBASE_VERSE: process.env.COINBASE_VERSE ?? '',
    COINBASE_VERSES: process.env.COINBASE_VERSES ?? '',
    STRATUM_V2_PORTS: process.env.STRATUM_V2_PORTS ?? '',
    PPLNS_STRATUM_V2_PORTS: process.env.PPLNS_STRATUM_V2_PORTS ?? '',
  };
}

function warn(config: ParsedConfig, key: string, message: string): void {
  if (!config.warned.has(key)) {
    config.warned.add(key);
    console.error(
      '========== BLOCK TEXT CONFIGURATION ERROR ==========\n' +
        message +
        '\n====================================================',
    );
  }
}

function isPrintable(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    /^[\x20-\x7e]+$/.test(value)
  );
}

export function isSv2ExtendedEnabled(): boolean {
  return (
    parsePortList(process.env.STRATUM_V2_PORTS).length > 0 ||
    parsePortList(process.env.PPLNS_STRATUM_V2_PORTS).length > 0
  );
}

export function coinbaseVerseBudget(
  heightBytes: number = MAINNET_HEIGHT_BYTES,
): number {
  const extranonceBytes = isSv2ExtendedEnabled()
    ? SV2_EXTENDED_TOTAL_EXTRANONCE_SIZE_BYTES
    : TOTAL_EXTRANONCE_SIZE_BYTES;
  return Math.max(
    0,
    MAX_SCRIPTSIG_BYTES -
      Math.max(MAINNET_HEIGHT_BYTES, heightBytes) -
      extranonceBytes,
  );
}

function loadConfig(): ParsedConfig {
  const env = readEnvironment();
  const key = JSON.stringify(env);
  if (cached != null && cached.key === key) {
    return cached;
  }
  const config: ParsedConfig = {
    key,
    poolTag: DEFAULT_POOL_TAG,
    verses: null,
    rotations: new Map<number, Buffer[]>(),
    warned: new Set<string>(),
  };
  cached = config;

  const requestedTag = (env.POOL_TAG ?? '').trim();
  const budget = coinbaseVerseBudget();
  if (requestedTag !== '') {
    if (
      isPrintable(env.POOL_TAG) &&
      Buffer.byteLength(requestedTag, 'utf8') <= budget
    ) {
      config.poolTag = requestedTag;
    } else {
      warn(
        config,
        'pool-tag',
        'POOL_TAG must be printable ASCII and at most ' +
          budget +
          ' bytes; using ' +
          DEFAULT_POOL_TAG,
      );
    }
  }

  const list = env.COINBASE_VERSES ?? '';
  const single = env.COINBASE_VERSE ?? '';
  if (list.trim() !== '') {
    try {
      const parsed = JSON.parse(list);
      if (!Array.isArray(parsed)) {
        throw new Error('expected a JSON array');
      }
      config.verses = parsed.map((text: unknown, index: number) => ({
        index,
        text: text as string,
      }));
    } catch {
      warn(
        config,
        'list',
        'COINBASE_VERSES must be a JSON array of strings; using the pool tag only',
      );
      config.verses = [];
    }
  } else if (single.trim() !== '') {
    config.verses = [{ index: 0, text: single }];
  }
  rotation(config, budget);
  return config;
}

function poolTagForBudget(config: ParsedConfig, budget: number): string {
  if (Buffer.byteLength(config.poolTag, 'utf8') <= budget) {
    return config.poolTag;
  }
  warn(
    config,
    'pool-tag-' + budget,
    'POOL_TAG exceeds the remaining ' +
      budget +
      '-byte budget; using ' +
      DEFAULT_POOL_TAG,
  );
  return DEFAULT_POOL_TAG;
}

function rotation(config: ParsedConfig, budget: number): Buffer[] {
  const existing = config.rotations.get(budget);
  if (existing != null) {
    return existing;
  }
  const result: Buffer[] = [];
  const poolTag = poolTagForBudget(config, budget);
  for (const verse of config.verses ?? []) {
    const label = 'Configured block verse ' + (verse.index + 1);
    if (!isPrintable(verse.text)) {
      warn(
        config,
        'invalid-' + verse.index,
        label + ' must be non-empty printable ASCII; skipping this verse',
      );
      continue;
    }
    const combined = poolTag + ' ' + verse.text;
    const bytes = Buffer.byteLength(combined, 'utf8');
    if (bytes > budget) {
      warn(
        config,
        'length-' + verse.index + '-' + budget,
        label +
          ' with the pool tag is ' +
          bytes +
          ' bytes; the limit is ' +
          budget +
          '. Skipping this verse without truncating it: ' +
          JSON.stringify(verse.text),
      );
      continue;
    }
    result.push(Buffer.from(combined, 'ascii'));
  }
  if (
    config.verses != null &&
    config.verses.length > 0 &&
    result.length === 0
  ) {
    warn(
      config,
      'none-' + budget,
      'No configured verses fit; using the pool tag only',
    );
  }
  config.rotations.set(budget, result);
  return result;
}

/** Call after the application has loaded its environment file. */
export function validateCoinbaseTagConfig(): void {
  try {
    const config = loadConfig();
    const budget = coinbaseVerseBudget();
    const count = rotation(config, budget).length;
    console.log(
      'Block text: pool tag ' +
        JSON.stringify(config.poolTag) +
        '; ' +
        count +
        ' of ' +
        (config.verses?.length ?? 0) +
        ' configured verses active; limit ' +
        budget +
        ' bytes (' +
        (isSv2ExtendedEnabled() ? 'Stratum V2 enabled' : 'Stratum V1 only') +
        ')',
    );
  } catch (error) {
    console.error('Block text configuration validation failed:', error);
  }
}

export function getCoinbaseTag(height: number, heightPrefix: Buffer): Buffer {
  try {
    const config = loadConfig();
    const budget = coinbaseVerseBudget(heightPrefix.length);
    const entries = rotation(config, budget);
    if (entries.length === 0) {
      return Buffer.from(poolTagForBudget(config, budget), 'ascii');
    }
    const index = ((height % entries.length) + entries.length) % entries.length;
    return Buffer.from(entries[index]);
  } catch (error) {
    console.error(
      'Unable to read block text configuration; using the default pool tag:',
      error,
    );
    return Buffer.from(DEFAULT_POOL_TAG, 'ascii');
  }
}
