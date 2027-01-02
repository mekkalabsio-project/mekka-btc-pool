import * as bitcoinjs from 'bitcoinjs-lib';
import { BehaviorSubject, firstValueFrom } from 'rxjs';

import { MiningJob } from '../models/MiningJob';
import { StratumV1JobsService } from '../services/stratum-v1-jobs.service';
import {
  coinbaseVerseBudget,
  validateCoinbaseTagConfig,
} from './coinbase-verse.utils';
import { patchCoinbasePrefixVarint } from './coinbase-prefix.utils';
import { MockRecording1 } from '../../test/models/MockRecording1';

const verses: string[] = [
  'Romans 12:21 Be not overcome of evil, but overcome evil with good.',
  'Philippians 4:13 I can do all things through Christ which strengtheneth me.',
  'Colossians 3:23 And whatsoever ye do, do it heartily, as to the Lord',
  'Matthew 6:33 But seek ye first the kingdom of God, and his righteousness',
  'Psalm 46:10 Be still, and know that I am God',
  "Psalm 118:23 This is the LORD's doing; it is marvellous in our eyes.",
  'Psalm 127:1 Except the LORD build the house, they labour in vain',
  'James 1:17 Every good gift and every perfect gift is from above',
  '1 Corinthians 10:31 do all to the glory of God',
  'Proverbs 16:3 Commit thy works unto the LORD',
];

describe('configurable block verse tag', () => {
  let template: any;
  const address = bitcoinjs.payments.p2wpkh({
    hash: Buffer.alloc(20, 1),
    network: bitcoinjs.networks.regtest,
  }).address as string;

  beforeAll(async () => {
    const source = new BehaviorSubject(MockRecording1.BLOCK_TEMPLATE);
    const jobs = new StratumV1JobsService({
      newBlockTemplate$: source.asObservable(),
      miningInfo: { blocks: MockRecording1.BLOCK_TEMPLATE.height - 1 },
    } as any);
    template = await firstValueFrom(jobs.newMiningJob$);
  });

  const keys = [
    'POOL_TAG',
    'COINBASE_VERSE',
    'COINBASE_VERSES',
    'STRATUM_V2_PORTS',
    'PPLNS_STRATUM_V2_PORTS',
  ];
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of keys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    jest.restoreAllMocks();
  });

  function inspect(height: number) {
    const t = { ...template, blockData: { ...template.blockData, height } };
    const job = new MiningJob(
      bitcoinjs.networks.regtest,
      '1',
      [{ address, percent: 100 }],
      t,
    );
    const notify = JSON.parse(job.response(t));
    const raw = Buffer.concat([
      Buffer.from(notify.params[2], 'hex'),
      Buffer.from('01020304', 'hex'),
      Buffer.from('05060708090a0b0c', 'hex'),
      Buffer.from(notify.params[3], 'hex'),
    ]);
    const tx = bitcoinjs.Transaction.fromBuffer(raw);
    const script = tx.ins[0].script;
    const sv2Prefix = patchCoinbasePrefixVarint(
      job.getCoinbasePrefixBuffer(),
      14,
    );
    expect(raw[41]).toBe(script.length);
    expect(sv2Prefix[41]).toBe(script.length + 2);
    const block = job.copyAndUpdateBlock(
      t,
      0,
      0,
      '01020304',
      '05060708090a0b0c',
      t.block.timestamp,
    );
    expect(block.transactions[0].ins[0].script.equals(script)).toBe(true);
    return { script, tx, t };
  }

  function heightLength(height: number): number {
    if (height <= 16) return 1;
    return 1 + bitcoinjs.script.number.encode(height).length;
  }

  function tag(height: number): string {
    const { script } = inspect(height);
    return script
      .subarray(heightLength(height), script.length - 12)
      .toString('ascii');
  }

  it('keeps the existing tag when unset or blank', () => {
    expect(tag(900000)).toBe('Public-Pool');
    process.env.POOL_TAG = '';
    process.env.COINBASE_VERSE = '';
    process.env.COINBASE_VERSES = '  ';
    expect(tag(900000)).toBe('Public-Pool');
    process.env.POOL_TAG = '   ';
    expect(tag(900000)).toBe('Public-Pool');
  });

  it('uses a custom pool tag without any verse', () => {
    process.env.POOL_TAG = '/MekkaHash/';
    expect(tag(900000)).toBe('/MekkaHash/');
    process.env.COINBASE_VERSES = '[]';
    expect(tag(900000)).toBe('/MekkaHash/');
  });

  it('puts the default pool tag before a single verse in miner jobs and submitted blocks', () => {
    process.env.COINBASE_VERSE = verses[4];
    expect(tag(900000)).toBe('Public-Pool ' + verses[4]);
    expect(tag(900001)).toBe('Public-Pool ' + verses[4]);
  });

  it.each([0, 1, 16, 17, 127, 128, 32767, 32768, 900000, 0x7fffff, 0x800000])(
    'rotates the verses that fit within the limit at height %s',
    (start) => {
      process.env.POOL_TAG = '/MekkaHash/';
      process.env.COINBASE_VERSE = 'single verse is overridden by rotation';
      process.env.COINBASE_VERSES = JSON.stringify(verses);
      const seen = new Set<string>();
      for (let h = start; h < start + verses.length; h++) {
        const { script } = inspect(h);
        const text = script
          .subarray(heightLength(h), script.length - 12)
          .toString('ascii');
        const limit = coinbaseVerseBudget(heightLength(h));
        const expected = verses
          .map((v) => '/MekkaHash/ ' + v)
          .filter((v) => Buffer.byteLength(v) <= limit);
        expect(text).toBe(expected[h % expected.length]);
        expect(script.length).toBeLessThanOrEqual(100);
        seen.add(text);
      }
      expect(seen.size).toBeGreaterThan(1);
    },
  );

  it('accepts 84 bytes on SV1 and skips 85 bytes', () => {
    process.env.POOL_TAG = '/MekkaHash/';
    const budget = coinbaseVerseBudget(4);
    expect(budget).toBe(84);
    const exact = 'A'.repeat(budget - '/MekkaHash/ '.length);
    process.env.COINBASE_VERSE = exact;
    expect(tag(900000)).toBe('/MekkaHash/ ' + exact);
    expect(inspect(900000).script.length).toBe(100);

    process.env.COINBASE_VERSE = exact + 'A';
    expect(tag(900000)).toBe('/MekkaHash/');
    expect(console.error).toHaveBeenCalled();
  });

  it.each(['STRATUM_V2_PORTS', 'PPLNS_STRATUM_V2_PORTS'])(
    'enforces 82 bytes when %s enables SV2',
    (setting) => {
      process.env.POOL_TAG = '/MekkaHash/';
      process.env[setting] = '3336';
      const make = (n: number) => 'B'.repeat(n - '/MekkaHash/ '.length);
      process.env.COINBASE_VERSES = JSON.stringify([
        make(82),
        make(83),
        make(84),
        'short verse',
      ]);
      validateCoinbaseTagConfig();
      expect(coinbaseVerseBudget()).toBe(82);
      expect([0, 1, 2].map(tag)).toEqual([
        '/MekkaHash/ ' + make(82),
        '/MekkaHash/ short verse',
        '/MekkaHash/ ' + make(82),
      ]);
      expect(inspect(900000).script.length + 2).toBe(100);
      expect(console.error).toHaveBeenCalledTimes(2);

      delete process.env[setting];
      expect(coinbaseVerseBudget()).toBe(84);
      expect(tag(1)).toBe('/MekkaHash/ ' + make(83));
    },
  );

  it('reports skipped verses at startup without truncating them', () => {
    process.env.POOL_TAG = '/MekkaHash/';
    const long = 'This verse is too long '.repeat(5);
    process.env.COINBASE_VERSES = JSON.stringify(['first', long, 'second']);
    validateCoinbaseTagConfig();
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).toContain(
      'Skipping this verse',
    );
    expect([0, 1, 2, 3].map(tag)).toEqual([
      '/MekkaHash/ first',
      '/MekkaHash/ second',
      '/MekkaHash/ first',
      '/MekkaHash/ second',
    ]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['too long', 'T'.repeat(85)],
    ['non-ASCII', 'tag' + String.fromCharCode(0xe9)],
    ['newline', String.fromCharCode(10) + 'tag'],
  ])('falls back safely for a pool tag that is %s', (_name, value) => {
    process.env.POOL_TAG = value;
    expect(() => validateCoinbaseTagConfig()).not.toThrow();
    expect(tag(900000)).toBe('Public-Pool');
    process.env.COINBASE_VERSE = 'short';
    expect(tag(900000)).toBe('Public-Pool short');
    expect(console.error).toHaveBeenCalled();
  });

  it.each([
    ['curly apostrophe', String.fromCharCode(0x2019)],
    ['newline', String.fromCharCode(10)],
    ['accent', String.fromCharCode(0xe9)],
  ])('falls back for unsupported text containing %s', (_name, value) => {
    process.env.COINBASE_VERSE = 'verse ' + value;
    expect(tag(900000)).toBe('Public-Pool');
  });

  it.each(['not json', '{}', '[]'])(
    'falls back for invalid or empty rotation config %s',
    (value) => {
      process.env.COINBASE_VERSES = value;
      expect(tag(900000)).toBe('Public-Pool');
    },
  );

  it('skips only invalid rotation entries', () => {
    process.env.COINBASE_VERSES = JSON.stringify([
      verses[4],
      42,
      '',
      'X'.repeat(100),
      verses[9],
    ]);
    expect([0, 1, 2, 3, 4, 5].map(tag)).toEqual([
      'Public-Pool ' + verses[4],
      'Public-Pool ' + verses[9],
      'Public-Pool ' + verses[4],
      'Public-Pool ' + verses[9],
      'Public-Pool ' + verses[4],
      'Public-Pool ' + verses[9],
    ]);
  });
});
