import * as bitcoinjs from 'bitcoinjs-lib';
import { BehaviorSubject, firstValueFrom } from 'rxjs';

import { MiningJob } from '../models/MiningJob';
import { StratumV1JobsService } from '../services/stratum-v1-jobs.service';
import { coinbaseVerseBudget } from './coinbase-verse.utils';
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

  beforeEach(() => {
    delete process.env.COINBASE_VERSE;
    delete process.env.COINBASE_VERSES;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.COINBASE_VERSE;
    delete process.env.COINBASE_VERSES;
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
    process.env.COINBASE_VERSE = '';
    process.env.COINBASE_VERSES = '  ';
    expect(tag(900000)).toBe('Public-Pool');
  });

  it('uses a single configured verse in miner jobs and submitted blocks', () => {
    process.env.COINBASE_VERSE = verses[0];
    expect(tag(900000)).toBe(verses[0]);
    expect(tag(900001)).toBe(verses[0]);
  });

  it.each([0, 1, 16, 17, 127, 128, 32767, 32768, 900000, 0x7fffff, 0x800000])(
    'rotates all ten suggested verses within the limit at height %s',
    (start) => {
      process.env.COINBASE_VERSE = 'single verse is overridden by rotation';
      process.env.COINBASE_VERSES = JSON.stringify(verses);
      const seen = new Set<string>();
      for (let h = start; h < start + verses.length; h++) {
        const { script } = inspect(h);
        const text = script
          .subarray(heightLength(h), script.length - 12)
          .toString('ascii');
        expect(text).toBe(verses[h % verses.length]);
        expect(script.length).toBeLessThanOrEqual(100);
        expect(script.length + 2).toBeLessThanOrEqual(100);
        seen.add(text);
      }
      expect(seen.size).toBe(10);
    },
  );

  it('accepts the exact byte budget and falls back without truncating longer text', () => {
    const budget = coinbaseVerseBudget(4);
    expect(budget).toBe(82);
    process.env.COINBASE_VERSE = 'A'.repeat(budget);
    const { script } = inspect(900000);
    expect(script.length).toBe(98);
    expect(script.length + 2).toBe(100);
    process.env.COINBASE_VERSE = 'A'.repeat(budget + 1);
    expect(tag(900000)).toBe('Public-Pool');
    expect(console.warn).toHaveBeenCalled();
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
    'falls back for invalid rotation config %s',
    (value) => {
      process.env.COINBASE_VERSES = value;
      expect(tag(900000)).toBe('Public-Pool');
    },
  );

  it('falls back only for an invalid rotation entry', () => {
    process.env.COINBASE_VERSES = JSON.stringify([
      verses[0],
      42,
      '',
      'X'.repeat(100),
      verses[5],
    ]);
    expect([0, 1, 2, 3, 4, 5].map(tag)).toEqual([
      verses[0],
      'Public-Pool',
      'Public-Pool',
      'Public-Pool',
      verses[5],
      verses[0],
    ]);
  });
});
