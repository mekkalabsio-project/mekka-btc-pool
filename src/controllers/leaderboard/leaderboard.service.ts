import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import {
  buildPplnsBasePayoutInformation,
  canonicalPayoutAddress,
  getFinderBonusPercent,
} from '../../ORM/payout-snapshot/finder-bonus';
import { PayoutMode } from '../../types/payout-mode';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

export interface LeaderboardEntry {
  rank: number;
  addressMasked: string;
  worker: string;
  mode: PayoutMode;
  bestDifficulty: number;
  hashrateHs: number;
  acceptedShares24h: number;
  online: boolean;
  lastSeen: string | null;
  windowSharePercent?: number;
}

export interface LeaderboardResponse {
  updatedAt: string;
  solo: LeaderboardEntry[];
  pplns: LeaderboardEntry[];
}

interface LeaderboardRow {
  address: string;
  clientName: string | null;
  payoutMode: PayoutMode;
  bestDifficulty: string | number;
  hashrateHs: string | number;
  acceptedShares24h: string | number;
  online: boolean;
  lastSeen: Date | string | null;
}

interface SnapshotRow {
  rewardSats: string;
  startBatchId: string;
  endBatchId: string;
  address: string;
  payoutSats: string;
}

export function clampLeaderboardLimit(value: unknown): number {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (
    typeof value === 'string' &&
    /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())
  ) {
    parsed = Number(value.trim());
  } else {
    return DEFAULT_LIMIT;
  }
  if (!Number.isFinite(parsed)) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(parsed)));
}

export function maskLeaderboardAddress(address: unknown): string {
  if (typeof address !== 'string') {
    return 'anonymous';
  }
  const value = Array.from(address.trim());
  if (value.length <= 12) {
    return 'anonymous';
  }
  const masked = `${value.slice(0, 6).join('')}...${value.slice(-4).join('')}`;
  return /coinbase/i.test(masked) ? 'anonymous' : masked;
}

export function safeLeaderboardWorker(
  worker: unknown,
  address: string,
): string {
  if (typeof worker !== 'string') {
    return 'unnamed';
  }
  const value = worker.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!value) {
    return 'unnamed';
  }
  const lower = value.toLowerCase();
  if (
    (address && lower.includes(address.trim().toLowerCase())) ||
    /(?:bc1|tb1|bcrt1)[a-z0-9]{11,}/i.test(value) ||
    /[13][a-km-zA-HJ-NP-Z1-9]{25,34}/.test(value) ||
    /coinbase/i.test(value)
  ) {
    return 'worker';
  }
  return Array.from(value).slice(0, 32).join('');
}

function finite(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function iso(value: Date | string | null): string | null {
  if (value == null) {
    return null;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

// $1 now, $2 start of the 24h window, $3 online cutoff, $4 recent hashrate cutoff, $5 limit.
export const LEADERBOARD_SQL = `
WITH sessions AS MATERIALIZED (
    SELECT
        c."address",
        c."clientName",
        c."payoutMode",
        MAX(c."bestDifficulty") AS "bestDifficulty",
        BOOL_OR(c."updatedAt" > $3::timestamptz) AS "online",
        SUM(CASE WHEN c."updatedAt" > $3::timestamptz THEN GREATEST(c."hashRate", 0) ELSE 0 END) AS "hashRate",
        MAX(c."updatedAt") AS "lastSeen"
    FROM "client_entity" c
    WHERE c."deletedAt" IS NULL
      AND c."updatedAt" >= $2::timestamptz
      AND c."payoutMode" IN ('solo', 'pplns')
      AND c."address" <> ''
      AND lower(btrim(c."clientName")) <> 'fee'
    GROUP BY c."address", c."clientName", c."payoutMode"
),
shares AS MATERIALIZED (
    SELECT
        s."address",
        s."clientName",
        s."payoutMode",
        COUNT(*) AS "acceptedShares24h",
        MAX(s."submissionDifficulty") AS "bestDifficulty",
        MAX(s."acceptedAt") AS "lastSeen",
        COALESCE(SUM(s."creditedDifficulty") FILTER (WHERE s."acceptedAt" > $4::timestamptz), 0) AS "recentDifficulty"
    FROM "accepted_share_entity" s
    WHERE s."acceptedAt" > $2::timestamptz
      AND s."acceptedAt" <= $1::timestamptz
      AND s."payoutMode" IN ('solo', 'pplns')
      AND s."address" <> ''
      AND lower(btrim(s."clientName")) <> 'fee'
    GROUP BY s."address", s."clientName", s."payoutMode"
),
combined AS (
    SELECT
        COALESCE(c."address", s."address") AS "address",
        COALESCE(c."clientName", s."clientName") AS "clientName",
        COALESCE(c."payoutMode", s."payoutMode") AS "payoutMode",
        ROUND(GREATEST(COALESCE(c."bestDifficulty", 0), COALESCE(s."bestDifficulty", 0), 0), 2) AS "bestDifficulty",
        COALESCE(s."acceptedShares24h", 0) AS "acceptedShares24h",
        (
            COALESCE(c."online", false)
            OR (c."address" IS NOT NULL AND COALESCE(s."lastSeen" > $3::timestamptz, false))
        ) AS "online",
        COALESCE(c."hashRate", 0) AS "sessionHashRate",
        COALESCE(s."recentDifficulty", 0) * 4294967296 / 600 AS "shareHashRate",
        GREATEST(c."lastSeen", s."lastSeen") AS "lastSeen"
    FROM sessions c
    FULL OUTER JOIN shares s
      ON c."address" = s."address"
     AND c."clientName" = s."clientName"
     AND c."payoutMode" = s."payoutMode"
),
metrics AS (
    SELECT
        "address",
        "clientName",
        "payoutMode",
        "bestDifficulty",
        ROUND(
            CASE
                WHEN NOT "online" THEN 0
                WHEN "sessionHashRate" > 0 THEN "sessionHashRate"
                ELSE "shareHashRate"
            END,
            2
        ) AS "hashrateHs",
        "acceptedShares24h",
        "online",
        "lastSeen"
    FROM combined
),
ranked AS (
    SELECT
        metrics.*,
        ROW_NUMBER() OVER (
            PARTITION BY "payoutMode"
            ORDER BY "bestDifficulty" DESC, "hashrateHs" DESC, "address" ASC, "clientName" ASC
        ) AS "position"
    FROM metrics
)
SELECT
    "address",
    "clientName",
    "payoutMode",
    "bestDifficulty",
    "hashrateHs",
    "acceptedShares24h",
    "online",
    "lastSeen"
FROM ranked
WHERE "position" <= $5::integer
ORDER BY "payoutMode", "position"
LIMIT ($5::integer * 2)
`;

export const PPLNS_SNAPSHOT_SQL = `
WITH latest AS MATERIALIZED (
    SELECT "id", "coinbaseValueSats", "startBatchId", "endBatchId"
    FROM "payout_snapshot"
    WHERE "payoutMode" = $1
      AND "status" = 'finalized'
    ORDER BY "createdAt" DESC, "id" DESC
    LIMIT 1
)
SELECT
    l."coinbaseValueSats"::text AS "rewardSats",
    l."startBatchId"::text AS "startBatchId",
    l."endBatchId"::text AS "endBatchId",
    e."address",
    e."payoutSats"::text AS "payoutSats"
FROM latest l
JOIN "payout_snapshot_entry" e ON e."snapshotId" = l."id"
WHERE e."payoutMode" = $1
  AND e."includedInCoinbase" = true
ORDER BY e."rank", e."id"
`;

export const PPLNS_WORKER_WINDOW_SQL = `
WITH bounds AS MATERIALIZED (
    SELECT
        (SELECT "startAcceptedAt" FROM "share_rollup_batch" WHERE "id" = $3::bigint) AS "startAt",
        (SELECT "endAcceptedAt" FROM "share_rollup_batch" WHERE "id" = $4::bigint) AS "endAt"
)
SELECT
    s."address",
    s."clientName",
    SUM(s."creditedDifficulty")::text AS "work"
FROM "share_rollup_batch_summary" s
CROSS JOIN bounds
WHERE s."payoutMode" = $1
  AND s."address" = ANY($2::varchar[])
  AND s."batchId" >= $3::bigint
  AND s."batchId" <= $4::bigint
  AND s."lastShareAt" >= bounds."startAt"
  AND s."lastShareAt" <= bounds."endAt"
GROUP BY s."address", s."clientName"
`;

@Injectable()
export class LeaderboardService {
  private readonly activeWindowMs: number;
  private readonly inFlight = new Map<number, Promise<LeaderboardResponse>>();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {
    const configured = Number(process.env.CLIENT_REPORT_ACTIVE_WINDOW_MS);
    this.activeWindowMs =
      Number.isInteger(configured) && configured > 0
        ? configured
        : 30 * 60 * 1000;
  }

  public getLeaderboard(limit?: unknown): Promise<LeaderboardResponse> {
    const safeLimit = clampLeaderboardLimit(limit);
    const existing = this.inFlight.get(safeLimit);
    if (existing) {
      return existing;
    }
    const request = this.dataSource
      .transaction('REPEATABLE READ', async (manager) => {
        await manager.query('SET TRANSACTION READ ONLY');
        await manager.query("SET LOCAL statement_timeout = '5s'");
        return this.load(manager, safeLimit);
      })
      .finally(() => {
        this.inFlight.delete(safeLimit);
      });
    this.inFlight.set(safeLimit, request);
    return request;
  }

  private async load(
    manager: EntityManager,
    limit: number,
  ): Promise<LeaderboardResponse> {
    const now = new Date();
    const time = now.getTime();
    const daySince = new Date(time - DAY_MS);
    const rows: LeaderboardRow[] = await manager.query(LEADERBOARD_SQL, [
      now,
      daySince,
      new Date(time - this.activeWindowMs),
      new Date(time - 10 * 60 * 1000),
      limit,
    ]);

    const response: LeaderboardResponse = {
      updatedAt: now.toISOString(),
      solo: [],
      pplns: [],
    };
    const validRows = (rows ?? []).filter(
      (row) =>
        (row.payoutMode === 'solo' || row.payoutMode === 'pplns') &&
        typeof row.address === 'string' &&
        row.address.length > 0,
    );
    const pplnsRows = validRows.filter((row) => row.payoutMode === 'pplns');
    const percentages =
      pplnsRows.length > 0
        ? await this.loadPplnsPercentages(manager, pplnsRows)
        : new Map<LeaderboardRow, number>();

    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    for (const mode of ['solo', 'pplns'] as const) {
      const sorted = validRows
        .filter((row) => row.payoutMode === mode)
        .sort(
          (a, b) =>
            finite(b.bestDifficulty) - finite(a.bestDifficulty) ||
            finite(b.hashrateHs) - finite(a.hashrateHs) ||
            compare(a.address, b.address) ||
            compare(a.clientName ?? '', b.clientName ?? ''),
        );
      response[mode] = sorted.slice(0, limit).map((row, index) => {
        const entry: LeaderboardEntry = {
          rank: index + 1,
          addressMasked: maskLeaderboardAddress(row.address),
          worker: safeLeaderboardWorker(row.clientName, row.address),
          mode,
          bestDifficulty: finite(row.bestDifficulty),
          hashrateHs: finite(row.hashrateHs),
          acceptedShares24h: finite(row.acceptedShares24h),
          online: row.online === true,
          lastSeen: iso(row.lastSeen),
        };
        if (mode === 'pplns') {
          entry.windowSharePercent = percentages.get(row) ?? 0;
        }
        return entry;
      });
    }
    return response;
  }

  private async loadPplnsPercentages(
    manager: EntityManager,
    rows: LeaderboardRow[],
  ): Promise<Map<LeaderboardRow, number>> {
    const result = new Map<LeaderboardRow, number>();
    const snapshot: SnapshotRow[] = await manager.query(PPLNS_SNAPSHOT_SQL, [
      'pplns',
    ]);
    if (!snapshot || snapshot.length === 0) {
      return result;
    }
    const reward = finite(snapshot[0].rewardSats);
    if (reward <= 0) {
      return result;
    }

    let outputs = snapshot.map((entry) => ({
      address: entry.address,
      amountSats: finite(entry.payoutSats),
    }));
    if (getFinderBonusPercent() > 0) {
      outputs = buildPplnsBasePayoutInformation(outputs, reward).map(
        (entry) => ({
          address: entry.address,
          amountSats: finite(entry.amountSats),
        }),
      );
    }
    const addressPercent = new Map<string, number>();
    for (const output of outputs) {
      const key = canonicalPayoutAddress(output.address);
      addressPercent.set(
        key,
        (addressPercent.get(key) ?? 0) + (output.amountSats / reward) * 100,
      );
    }

    const relevant = rows.filter(
      (row) =>
        (addressPercent.get(canonicalPayoutAddress(row.address)) ?? 0) > 0,
    );
    if (relevant.length === 0) {
      return result;
    }
    const addresses = new Set<string>();
    for (const row of relevant) {
      const key = canonicalPayoutAddress(row.address);
      addresses.add(row.address);
      addresses.add(key);
      for (const entry of snapshot) {
        if (canonicalPayoutAddress(entry.address) === key) {
          addresses.add(entry.address);
        }
      }
    }
    const work: { address: string; clientName: string; work: string }[] =
      await manager.query(PPLNS_WORKER_WINDOW_SQL, [
        'pplns',
        [...addresses],
        snapshot[0].startBatchId,
        snapshot[0].endBatchId,
      ]);

    const totals = new Map<string, number>();
    const workers = new Map<string, number>();
    for (const item of work ?? []) {
      const key = canonicalPayoutAddress(item.address);
      const amount = finite(item.work);
      totals.set(key, (totals.get(key) ?? 0) + amount);
      const workerKey = JSON.stringify([key, item.clientName]);
      workers.set(workerKey, (workers.get(workerKey) ?? 0) + amount);
    }

    for (const row of relevant) {
      const key = canonicalPayoutAddress(row.address);
      const total = totals.get(key) ?? 0;
      const worker =
        workers.get(JSON.stringify([key, row.clientName ?? ''])) ?? 0;
      const percent =
        total > 0 ? (addressPercent.get(key) ?? 0) * (worker / total) : 0;
      result.set(
        row,
        Number.isFinite(percent) ? Math.round(percent * 10000) / 10000 : 0,
      );
    }
    return result;
  }
}
