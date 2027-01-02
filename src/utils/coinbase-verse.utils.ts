import {
  SV2_EXTENDED_TOTAL_EXTRANONCE_SIZE_BYTES,
  TOTAL_EXTRANONCE_SIZE_BYTES,
} from '../models/stratum.constants';

const DEFAULT_POOL_TAG = Buffer.from('Public-Pool');
const MAX_SCRIPTSIG_BYTES = 100;
// Use one tag across all workers and reserve the largest pool-built layout,
// including Stratum V2 extended channels.
const RESERVED_EXTRANONCE_BYTES = Math.max(
  TOTAL_EXTRANONCE_SIZE_BYTES,
  SV2_EXTENDED_TOTAL_EXTRANONCE_SIZE_BYTES,
);

type ParsedConfig = {
  single: string | undefined;
  list: string | undefined;
  verses: unknown[] | null;
  warned: Set<string>;
};

let cached: ParsedConfig | null = null;

function warn(config: ParsedConfig, key: string, message: string): void {
  if (!config.warned.has(key)) {
    config.warned.add(key);
    console.warn(message + '; using the default pool tag');
  }
}

function loadConfig(): ParsedConfig {
  const single = process.env.COINBASE_VERSE;
  const list = process.env.COINBASE_VERSES;
  if (cached != null && cached.single === single && cached.list === list) {
    return cached;
  }
  const config: ParsedConfig = {
    single,
    list,
    verses: null,
    warned: new Set<string>(),
  };
  if (list != null && list.trim() !== '') {
    try {
      const parsed = JSON.parse(list);
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error('expected a non-empty JSON array');
      }
      config.verses = parsed;
    } catch {
      warn(
        config,
        'list',
        'COINBASE_VERSES must be a non-empty JSON array of strings',
      );
      config.verses = [null];
    }
  } else if (single != null && single.trim() !== '') {
    config.verses = [single];
  }
  cached = config;
  return config;
}

export function coinbaseVerseBudget(heightBytes: number): number {
  return Math.max(
    0,
    MAX_SCRIPTSIG_BYTES - heightBytes - RESERVED_EXTRANONCE_BYTES,
  );
}

export function getCoinbaseTag(height: number, heightPrefix: Buffer): Buffer {
  const config = loadConfig();
  if (config.verses == null) {
    return Buffer.from(DEFAULT_POOL_TAG);
  }
  const index = height % config.verses.length;
  const verse = config.verses[index];
  const budget = coinbaseVerseBudget(heightPrefix.length);

  if (
    typeof verse !== 'string' ||
    verse.trim() === '' ||
    !/^[\x20-\x7e]+$/.test(verse)
  ) {
    warn(
      config,
      'invalid-' + index,
      'Configured block verse ' +
        (index + 1) +
        ' must be non-empty printable ASCII',
    );
    return Buffer.from(DEFAULT_POOL_TAG);
  }
  const encoded = Buffer.from(verse, 'ascii');
  if (encoded.length > budget) {
    warn(
      config,
      'length-' + index + '-' + budget,
      'Configured block verse ' +
        (index + 1) +
        ' is ' +
        encoded.length +
        ' bytes; the budget is ' +
        budget,
    );
    return Buffer.from(DEFAULT_POOL_TAG);
  }
  return encoded;
}
