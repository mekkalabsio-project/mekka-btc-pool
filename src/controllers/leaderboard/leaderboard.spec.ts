import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { LeaderboardController } from './leaderboard.controller';
import {
  clampLeaderboardLimit,
  LEADERBOARD_SQL,
  LeaderboardService,
  maskLeaderboardAddress,
  PPLNS_SNAPSHOT_SQL,
  PPLNS_WORKER_WINDOW_SQL,
  safeLeaderboardWorker,
} from './leaderboard.service';

// Synthetic identifiers only.
const A = 'bc1q' + 'a'.repeat(34) + 'aaaa';
const B = 'bc1q' + 'b'.repeat(34) + 'bbbb';
const FEE = 'bc1q' + 'f'.repeat(34) + 'ffff';
const SEEN = '2026-01-01T12:00:00.000Z';

function row(overrides: Record<string, unknown> = {}) {
  return {
    address: A,
    clientName: 'rig1',
    payoutMode: 'solo',
    bestDifficulty: '100.50',
    hashrateHs: '1000',
    acceptedShares24h: '12',
    online: true,
    lastSeen: new Date(SEEN),
    ...overrides,
  };
}

function setup(
  data: {
    rows?: any[];
    snapshot?: any[];
    work?: any[];
  } = {},
) {
  const query = jest.fn<Promise<any[]>, [sql: string, params?: unknown[]]>(
    async (sql) => {
      if (sql === LEADERBOARD_SQL) return data.rows ?? [];
      if (sql === PPLNS_SNAPSHOT_SQL) return data.snapshot ?? [];
      if (sql === PPLNS_WORKER_WINDOW_SQL) return data.work ?? [];
      return [];
    },
  );
  const transaction = jest.fn(
    async (_isolation: string, fn: (manager: any) => Promise<unknown>) =>
      fn({ query }),
  );
  const service = new LeaderboardService({
    transaction,
  } as unknown as DataSource);
  return { service, query, transaction };
}

function snapshot(entries: [string, number][]) {
  return entries.map(([address, payout]) => ({
    rewardSats: '100000000',
    startBatchId: '1',
    endBatchId: '3',
    address,
    payoutSats: String(payout),
  }));
}

describe('pool-wide mode leaderboard', () => {
  const envKeys = [
    'PAYOUT_FINDER_BONUS_PERCENT',
    'PAYOUT_FEE_PERCENT',
    'PAYOUT_FEE_ADDRESS',
    'PAYOUT_FOUNDER_FEE_PERCENT',
    'PAYOUT_FOUNDER_FEE_ADDRESS',
    'PAYOUT_MIN_OUTPUT_SATS',
    'PAYOUT_MAX_COINBASE_OUTPUTS',
    'CLIENT_REPORT_ACTIVE_WINDOW_MS',
  ];
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const key of envKeys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  describe('masking', () => {
    it('shows only the first six and last four characters', () => {
      expect(maskLeaderboardAddress(A)).toBe('bc1qaa...aaaa');
      expect(maskLeaderboardAddress('1234567890123')).toBe('123456...0123');
    });

    it.each([
      undefined,
      null,
      '',
      ' ',
      'a',
      '1234567890',
      '12345678901',
      '123456789012',
      123,
      {},
      [],
    ])('fully hides short or invalid address %p', (value) => {
      expect(maskLeaderboardAddress(value)).toBe('anonymous');
    });

    it('never returns a full address', () => {
      for (let length = 0; length <= 100; length++) {
        const address = 'x'.repeat(length);
        const masked = maskLeaderboardAddress(address);
        if (length > 0) expect(masked).not.toBe(address);
      }
    });

    it('hides wallet addresses placed in worker names', () => {
      expect(safeLeaderboardWorker(A, A)).toBe('worker');
      expect(safeLeaderboardWorker('prefix-' + A.toUpperCase(), A)).toBe(
        'worker',
      );
      expect(safeLeaderboardWorker(B, A)).toBe('worker');
      expect(safeLeaderboardWorker('1' + 'A'.repeat(33), A)).toBe('worker');
      expect(safeLeaderboardWorker('3' + 'b'.repeat(33), A)).toBe('worker');
      expect(safeLeaderboardWorker('shortid', 'shortid')).toBe('worker');
      expect(safeLeaderboardWorker('my-coinbase-rig', A)).toBe('worker');
      expect(safeLeaderboardWorker('  rig1  ', A)).toBe('rig1');
      expect(safeLeaderboardWorker('', A)).toBe('unnamed');
      expect(safeLeaderboardWorker(null, A)).toBe('unnamed');
      expect(safeLeaderboardWorker('r'.repeat(64), A)).toHaveLength(32);
    });

    it('serializes only masked addresses and no unexpected database fields', async () => {
      const { service } = setup({
        rows: [
          row({ sessionId: 'internal', extra: A }),
          row({ address: B, clientName: B, payoutMode: 'pplns' }),
          row({ address: 'short', clientName: 'short' }),
        ],
      });
      const result = await service.getLeaderboard();
      const serialized = JSON.stringify(result);
      for (const address of [A, B, 'short', 'internal']) {
        expect(serialized).not.toContain(address);
      }
      expect(serialized.toLowerCase()).not.toContain('coinbase');
      expect(Object.keys(result).sort()).toEqual([
        'pplns',
        'solo',
        'updatedAt',
      ]);
      expect(Object.keys(result.solo[0]).sort()).toEqual([
        'acceptedShares24h',
        'addressMasked',
        'bestDifficulty',
        'hashrateHs',
        'lastSeen',
        'mode',
        'online',
        'rank',
        'worker',
      ]);
      expect(result.pplns[0]).toHaveProperty('windowSharePercent', 0);
    });
  });

  it('separates solo and PPLNS when one address mines both modes', async () => {
    const { service } = setup({
      rows: [
        row({ payoutMode: 'solo', bestDifficulty: 10 }),
        row({ payoutMode: 'pplns', bestDifficulty: 20, acceptedShares24h: 30 }),
        row({
          address: B,
          clientName: 'external',
          payoutMode: 'pplns',
          bestDifficulty: 5,
          online: false,
          hashrateHs: 0,
        }),
        row({ payoutMode: 'unknown', bestDifficulty: 999 }),
      ],
    });
    const result = await service.getLeaderboard();
    expect(result.solo).toEqual([
      {
        rank: 1,
        addressMasked: maskLeaderboardAddress(A),
        worker: 'rig1',
        mode: 'solo',
        bestDifficulty: 10,
        hashrateHs: 1000,
        acceptedShares24h: 12,
        online: true,
        lastSeen: SEEN,
      },
    ]);
    expect(
      result.pplns.map((entry) => [
        entry.rank,
        entry.worker,
        entry.mode,
        entry.bestDifficulty,
      ]),
    ).toEqual([
      [1, 'rig1', 'pplns', 20],
      [2, 'external', 'pplns', 5],
    ]);
    expect(result.pplns[1].online).toBe(false);
    expect(result.pplns[0].acceptedShares24h).toBe(30);
  });

  it('ranks by best difficulty, then hashrate, independently for each mode', async () => {
    const { service } = setup({
      rows: [
        row({ clientName: 'low', bestDifficulty: '9', hashrateHs: '9000' }),
        row({
          clientName: 'tie-slow',
          bestDifficulty: '100',
          hashrateHs: '20',
        }),
        row({
          clientName: 'tie-fast',
          bestDifficulty: '100',
          hashrateHs: '100',
        }),
        row({ clientName: 'high', bestDifficulty: '200', hashrateHs: '1' }),
        row({
          clientName: 'p1',
          payoutMode: 'pplns',
          bestDifficulty: 50,
          hashrateHs: 1,
        }),
        row({
          clientName: 'p2',
          payoutMode: 'pplns',
          bestDifficulty: 50,
          hashrateHs: 2,
        }),
      ],
    });
    const result = await service.getLeaderboard(3);
    expect(result.solo.map((entry) => [entry.rank, entry.worker])).toEqual([
      [1, 'high'],
      [2, 'tie-fast'],
      [3, 'tie-slow'],
    ]);
    expect(result.pplns.map((entry) => [entry.rank, entry.worker])).toEqual([
      [1, 'p2'],
      [2, 'p1'],
    ]);
  });

  describe('limit', () => {
    it.each([
      [undefined, 25],
      [null, 25],
      ['', 25],
      ['abc', 25],
      ['10abc', 25],
      [['1', '2'], 25],
      [{}, 25],
      [NaN, 25],
      [Infinity, 25],
      ['1; DROP TABLE client_entity', 25],
      ['0', 1],
      [-5, 1],
      ['0.5', 1],
      [1, 1],
      ['7', 7],
      ['7.9', 7],
      [100, 100],
      ['101', 100],
      [1000000, 100],
    ])('normalizes %p to %p', async (input, expected) => {
      expect(clampLeaderboardLimit(input)).toBe(expected);
      const rows = Array.from({ length: 120 }, (_, i) => [
        row({ clientName: 's' + i, bestDifficulty: i + 1 }),
        row({
          clientName: 'p' + i,
          bestDifficulty: i + 1,
          payoutMode: 'pplns',
        }),
      ]).flat();
      const { service, query } = setup({ rows });
      const result = await new LeaderboardController(service).getLeaderboard(
        input,
      );
      expect(result.solo).toHaveLength(expected as number);
      expect(result.pplns).toHaveLength(expected as number);
      const call = query.mock.calls.find(([sql]) => sql === LEADERBOARD_SQL);
      expect(call[1][4]).toBe(expected);
      expect(call[0]).not.toContain('DROP TABLE');
    });
  });

  it('returns empty arrays for an empty database without querying payout snapshots', async () => {
    const { service, query } = setup();
    const result = await service.getLeaderboard();
    expect(result.solo).toEqual([]);
    expect(result.pplns).toEqual([]);
    expect(new Date(result.updatedAt).toISOString()).toBe(result.updatedAt);
    expect(query.mock.calls.some(([sql]) => sql === PPLNS_SNAPSHOT_SQL)).toBe(
      false,
    );
  });

  it('uses a read-only transaction and bounded parameterized queries', async () => {
    const { service, query, transaction } = setup({
      rows: [row({ payoutMode: 'pplns' })],
      snapshot: snapshot([[A, 100000000]]),
      work: [{ address: A, clientName: 'rig1', work: '10' }],
    });
    await service.getLeaderboard();
    expect(transaction.mock.calls[0][0]).toBe('REPEATABLE READ');
    expect(query.mock.calls[0][0]).toBe('SET TRANSACTION READ ONLY');
    expect(query.mock.calls[1][0]).toContain('statement_timeout');

    const params = query.mock.calls.find(
      ([sql]) => sql === LEADERBOARD_SQL,
    )[1] as any[];
    expect((params[0] as Date).getTime() - (params[1] as Date).getTime()).toBe(
      24 * 60 * 60 * 1000,
    );
    expect((params[0] as Date).getTime() - (params[2] as Date).getTime()).toBe(
      30 * 60 * 1000,
    );
    expect(LEADERBOARD_SQL).toContain('c."deletedAt" IS NULL');
    expect(LEADERBOARD_SQL).toContain('s."acceptedAt" > $2::timestamptz');
    expect(LEADERBOARD_SQL).toContain('s."acceptedAt" <= $1::timestamptz');
    expect(LEADERBOARD_SQL).toContain('LIMIT ($5::integer * 2)');
    expect(LEADERBOARD_SQL).toContain('c."payoutMode" = s."payoutMode"');

    for (const [sql] of query.mock.calls) {
      expect(sql).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE)\b/i,
      );
      expect(sql).not.toContain(A);
    }
  });

  describe('PPLNS window share', () => {
    it('splits each address share across its workers using the latest snapshot window', async () => {
      const { service } = setup({
        rows: [
          row({ payoutMode: 'pplns', clientName: 'one', bestDifficulty: 4 }),
          row({ payoutMode: 'pplns', clientName: 'two', bestDifficulty: 3 }),
          row({
            payoutMode: 'pplns',
            address: B,
            clientName: 'three',
            bestDifficulty: 2,
          }),
          row({
            payoutMode: 'pplns',
            address: B,
            clientName: 'new',
            bestDifficulty: 1,
          }),
        ],
        snapshot: snapshot([
          [A, 60000000],
          [B, 40000000],
        ]),
        work: [
          { address: A, clientName: 'one', work: '30' },
          { address: A, clientName: 'two', work: '10' },
          { address: B, clientName: 'three', work: '20' },
        ],
      });
      const result = await service.getLeaderboard(2);
      expect(result.pplns.map((entry) => entry.windowSharePercent)).toEqual([
        45, 15,
      ]);
      const all = await service.getLeaderboard();
      expect(all.pplns.map((entry) => entry.windowSharePercent)).toEqual([
        45, 15, 40, 0,
      ]);
    });

    it('matches the expected base payout after pool fee and finder bonus', async () => {
      process.env.PAYOUT_FINDER_BONUS_PERCENT = '5';
      process.env.PAYOUT_FEE_PERCENT = '0.90';
      process.env.PAYOUT_FEE_ADDRESS = FEE;
      const { service } = setup({
        rows: [row({ payoutMode: 'pplns' })],
        snapshot: snapshot([
          [A, 99100000],
          [FEE, 900000],
        ]),
        work: [{ address: A, clientName: 'rig1', work: '10' }],
      });
      const result = await service.getLeaderboard();
      expect(result.pplns[0].windowSharePercent).toBe(94.1);
      expect(JSON.stringify(result)).not.toContain(FEE);
    });

    it('returns zero when the reward or window work is zero', async () => {
      const zeroReward = setup({
        rows: [row({ payoutMode: 'pplns' })],
        snapshot: [{ ...snapshot([[A, 100]])[0], rewardSats: '0' }],
      });
      expect(
        (await zeroReward.service.getLeaderboard()).pplns[0].windowSharePercent,
      ).toBe(0);

      const zeroWork = setup({
        rows: [row({ payoutMode: 'pplns' })],
        snapshot: snapshot([[A, 100000000]]),
        work: [{ address: A, clientName: 'rig1', work: '0' }],
      });
      expect(
        (await zeroWork.service.getLeaderboard()).pplns[0].windowSharePercent,
      ).toBe(0);
    });
  });

  it('handles invalid numeric values and missing timestamps', async () => {
    const { service } = setup({
      rows: [
        row({
          bestDifficulty: 'NaN',
          hashrateHs: null,
          acceptedShares24h: '-1',
          lastSeen: null,
        }),
      ],
    });
    const [entry] = (await service.getLeaderboard()).solo;
    expect(entry).toMatchObject({
      bestDifficulty: 0,
      hashrateHs: 0,
      acceptedShares24h: 0,
      lastSeen: null,
    });
  });

  it('coalesces concurrent requests and recovers after a database error', async () => {
    const { service, transaction } = setup();
    const [first, second] = await Promise.all([
      service.getLeaderboard(),
      service.getLeaderboard('25'),
    ]);
    expect(first).toBe(second);
    expect(transaction).toHaveBeenCalledTimes(1);

    transaction.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.getLeaderboard()).rejects.toThrow(
      'database unavailable',
    );
    await expect(service.getLeaderboard()).resolves.toMatchObject({
      solo: [],
      pplns: [],
    });
  });

  it('serves GET /api/info/leaderboard and rejects write methods', async () => {
    const { service } = setup({ rows: [row()] });
    const module = await Test.createTestingModule({
      controllers: [LeaderboardController],
      providers: [{ provide: LeaderboardService, useValue: service }],
    }).compile();
    const app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.setGlobalPrefix('api');
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    try {
      const http = app.getHttpAdapter().getInstance();
      const get = await http.inject({
        method: 'GET',
        url: '/api/info/leaderboard?limit=1',
      });
      expect(get.statusCode).toBe(200);
      expect(get.json().solo).toHaveLength(1);
      expect(get.body).not.toContain(A);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        const response = await http.inject({
          method,
          url: '/api/info/leaderboard',
        });
        expect(response.statusCode).toBe(404);
      }
    } finally {
      await app.close();
    }
  });
});
