import * as bitcoinjs from 'bitcoinjs-lib';

import { MockRecording1 } from '../../../test/models/MockRecording1';
import { MiningJob } from '../../models/MiningJob';
import { StratumV1Client } from '../../models/StratumV1Client';
import { StratumV2Client } from '../../models/StratumV2Client';
import { createPayoutOutputIdentity, StratumV1JobsService } from '../../services/stratum-v1-jobs.service';
import { buildPplnsBasePayoutInformation, buildPplnsPayoutInformation } from './finder-bonus';
import { buildPayoutDistribution } from './payout-distribution';
import { PayoutSnapshotService } from './payout-snapshot.service';

jest.mock('../../services/bitcoin-rpc.service');

// Synthetic test-only addresses derived from fixed byte patterns.
const synthetic = (n: number) => bitcoinjs.payments.p2wpkh({
    hash: Buffer.alloc(20, n),
    network: bitcoinjs.networks.bitcoin,
}).address;
const A = synthetic(1);
const B = synthetic(4);
const NEW = synthetic(5);
const TREASURY = synthetic(2);
const FOUNDER = synthetic(3);
const BLOCK = 312_500_000;

const KEYS = [
    'PAYOUT_FINDER_BONUS_PERCENT',
    'SOLO_FEE_ENABLED',
    'PAYOUT_FEE_ADDRESS',
    'PAYOUT_FEE_PERCENT',
    'PAYOUT_FOUNDER_FEE_ADDRESS',
    'PAYOUT_FOUNDER_FEE_PERCENT',
    'PAYOUT_MIN_OUTPUT_SATS',
    'PAYOUT_MAX_COINBASE_OUTPUTS',
    'PAYOUT_SNAPSHOT_ENABLED',
];

function snapshot(work: [string, number][], reward = BLOCK) {
    return buildPayoutDistribution({
        addressWork: work.map(([address, creditedDifficulty]) => ({
            address,
            creditedDifficulty,
            acceptedShareCount: 1,
        })),
        balances: [],
        coinbaseValueSats: reward,
        feeAddress: TREASURY,
        feePercent: 0.9,
        founderFeeAddress: FOUNDER,
        founderFeePercent: 0.2,
        minOutputSats: 546,
        coinbaseWeightBudget: 26000,
    }).payoutOutputs.map(row => ({ address: row.address, amountSats: row.payoutSats }));
}

function templateFor(outputs: any[], reward = BLOCK, mode = 'pplns') {
    return {
        blockData: {
            id: 'finder-test',
            height: 900000,
            coinbasevalue: reward,
            payoutMode: mode,
            payoutSnapshotId: mode === 'pplns' ? '42' : undefined,
            payoutOutputs: mode === 'pplns' ? outputs : undefined,
        },
        block: {
            prevHash: Buffer.alloc(32, 1),
            witnessCommit: Buffer.alloc(32, 7),
            version: 1,
            timestamp: parseInt(MockRecording1.TIME, 16),
        },
        merkle_branch: [],
    } as any;
}

function decode(outputs: any[], reward = BLOCK): Record<string, number> {
    const job = new MiningJob(bitcoinjs.networks.bitcoin, '1', outputs, templateFor(outputs, reward));
    const tx = bitcoinjs.Transaction.fromBuffer(Buffer.concat([
        job.getCoinbasePrefixBuffer(),
        Buffer.alloc(12),
        job.getCoinbaseSuffixBuffer(),
    ]));
    const witness = tx.outs[tx.outs.length - 1];
    expect(witness.value).toBe(0);
    expect(witness.script[0]).toBe(bitcoinjs.opcodes.OP_RETURN);
    expect(tx.outs.reduce((sum, output) => sum + output.value, 0)).toBe(reward);
    expect(outputs.reduce((sum, output) => sum + (output.amountSats ?? 0), 0)).toBe(reward);
    const paid: Record<string, number> = {};
    for (const output of tx.outs.slice(0, -1)) {
        const address = bitcoinjs.address.fromOutputScript(output.script, bitcoinjs.networks.bitcoin);
        expect(paid[address]).toBeUndefined();
        expect(Number.isSafeInteger(output.value)).toBe(true);
        expect(output.value).toBeGreaterThan(0);
        paid[address] = output.value;
    }
    return paid;
}

describe('PPLNS block finder bonus', () => {
    let saved: NodeJS.ProcessEnv;

    beforeEach(() => {
        saved = { ...process.env };
        for (const key of KEYS) {
            delete process.env[key];
        }
        process.env.PAYOUT_FEE_ADDRESS = TREASURY;
        process.env.PAYOUT_FEE_PERCENT = '0.90';
        process.env.PAYOUT_FOUNDER_FEE_ADDRESS = FOUNDER;
        process.env.PAYOUT_FOUNDER_FEE_PERCENT = '0.20';
        process.env.PAYOUT_MIN_OUTPUT_SATS = '546';
    });

    afterEach(() => {
        process.env = saved;
    });

    const clients = [
        { name: 'Stratum V1', proto: StratumV1Client.prototype as any },
        { name: 'Stratum V2', proto: StratumV2Client.prototype as any },
    ];
    const payout = (proto: any, outputs: any[], finder: string, reward = BLOCK) =>
        proto.getPayoutInformation.call({ payoutMode: 'pplns' }, templateFor(outputs, reward), finder);

    describe.each(clients)('$name', ({ proto }) => {
        it.each([undefined, '', '0'])('leaves PPLNS unchanged when the bonus is %p', value => {
            if (value !== undefined) {
                process.env.PAYOUT_FINDER_BONUS_PERCENT = value;
            }
            const shared = snapshot([[A, 60], [B, 40]]);
            expect(payout(proto, shared, B)).toBe(shared);
            expect(decode(shared)).toEqual({
                [TREASURY]: 2_187_500,
                [FOUNDER]: 625_000,
                [A]: 185_812_500,
                [B]: 123_875_000,
            });
        });

        describe('with a 5% bonus and 0.90% fee', () => {
            beforeEach(() => {
                process.env.PAYOUT_FINDER_BONUS_PERCENT = '5';
            });

            it('case A: merges the sole miner bonus and PPLNS share into one output', () => {
                const paid = decode(payout(proto, snapshot([[A, 1]]), A));
                expect(paid).toEqual({
                    [A]: 309_687_500,
                    [TREASURY]: 2_187_500,
                    [FOUNDER]: 625_000,
                });
            });

            it('case B: pays the 40% finder 42.64% and the 60% miner 56.46%', () => {
                const shared = snapshot([[A, 60], [B, 40]]);
                const copy = JSON.parse(JSON.stringify(shared));
                expect(decode(payout(proto, shared, B))).toEqual({
                    [A]: 176_437_500,
                    [B]: 133_250_000,
                    [TREASURY]: 2_187_500,
                    [FOUNDER]: 625_000,
                });
                expect(decode(payout(proto, shared, A))[A]).toBe(15_625_000 + 176_437_500);
                expect(shared).toEqual(copy);
            });

            it('case C: adds a 5% output for a finder outside the PPLNS window', () => {
                expect(decode(payout(proto, snapshot([[A, 60], [B, 40]]), NEW))).toEqual({
                    [A]: 176_437_500,
                    [B]: 117_625_000,
                    [NEW]: 15_625_000,
                    [TREASURY]: 2_187_500,
                    [FOUNDER]: 625_000,
                });
            });

            it.each([TREASURY, FOUNDER])('merges the bonus when a fee recipient finds the block (%s)', finder => {
                const paid = decode(payout(proto, snapshot([[A, 1]]), finder));
                const expected: Record<string, number> = {
                    [A]: 294_062_500,
                    [TREASURY]: 2_187_500,
                    [FOUNDER]: 625_000,
                };
                expected[finder] += 15_625_000;
                expect(paid).toEqual(expected);

                const overlapping = decode(payout(proto, snapshot([[finder, 60], [B, 40]]), finder));
                const fee = finder === TREASURY ? 2_187_500 : 625_000;
                expect(overlapping[finder]).toBe(fee + 176_437_500 + 15_625_000);
                expect(overlapping[B]).toBe(117_625_000);
            });

            it('merges uppercase and lowercase encodings of the same SegWit address', () => {
                const paid = decode(payout(proto, snapshot([[A, 1]]), A.toUpperCase()));
                expect(Object.keys(paid)).toHaveLength(3);
                expect(paid[A]).toBe(309_687_500);
            });

            it.each([312_500_001, 312_500_999, 313_123_457, 156_250_003])(
                'conserves every satoshi for reward %s',
                reward => {
                    const paid = decode(payout(proto, snapshot([[A, 1], [B, 2], [NEW, 4]], reward), B, reward), reward);
                    const fee = Number(BigInt(reward) * 9000n / 1_000_000n);
                    const founder = Number(BigInt(reward) * 2000n / 1_000_000n);
                    const bonus = Number(BigInt(reward) * 50000n / 1_000_000n);
                    expect(paid[FOUNDER]).toBe(founder);
                    expect(paid[TREASURY]).toBe(fee - founder);
                    expect(paid[A] + paid[B] + paid[NEW]).toBe(reward - fee);
                    const pool = reward - fee - bonus;
                    expect(Math.abs(paid[A] - pool / 7)).toBeLessThanOrEqual(1);
                    expect(Math.abs(paid[B] - bonus - pool * 2 / 7)).toBeLessThanOrEqual(1);
                    expect(Math.abs(paid[NEW] - pool * 4 / 7)).toBeLessThanOrEqual(1);
                },
            );

            it('redistributes dust among miners and preserves the finder and fees', () => {
                const paid = decode(payout(proto, snapshot([[A, 1_000_000], [B, 1]]), NEW));
                expect(paid[B]).toBeUndefined();
                expect(paid[NEW]).toBe(15_625_000);
                expect(paid[A]).toBe(294_062_500);
                expect(paid[TREASURY]).toBe(2_187_500);
                expect(paid[FOUNDER]).toBe(625_000);
                for (const amount of Object.values(paid)) {
                    expect(amount).toBeGreaterThanOrEqual(546);
                }
                const merged = decode(payout(proto, snapshot([[A, 1_000_000], [B, 1]]), B));
                expect(merged[B]).toBeGreaterThanOrEqual(15_625_000);
            });

            it('does not change Solo payouts', () => {
                process.env.SOLO_FEE_ENABLED = 'true';
                const outputs = proto.getPayoutInformation.call(
                    { payoutMode: 'solo' },
                    templateFor([], BLOCK, 'solo'),
                    A,
                );
                expect(decode(outputs)).toEqual({
                    [A]: 309_687_500,
                    [TREASURY]: 2_187_500,
                    [FOUNDER]: 625_000,
                });
            });

            it('still withholds PPLNS work when there is no snapshot', () => {
                expect(payout(proto, [], A)).toBeNull();
            });
        });
    });

    it('separates cached jobs by finder and shares jobs between workers of one address', () => {
        const shared = snapshot([[A, 60], [B, 40]]);
        const template = templateFor(shared);
        const context = (address: string) => ({
            payoutMode: 'pplns',
            clientAuthorization: { address },
            getPayoutInformation: (StratumV1Client.prototype as any).getPayoutInformation,
        });
        const identity = (address: string) =>
            (StratumV1Client.prototype as any).getPayoutIdentity.call(context(address), template);

        expect(identity(A)).toBe(['pplns', '42'].join(String.fromCharCode(0)));
        process.env.PAYOUT_FINDER_BONUS_PERCENT = '0';
        expect(identity(B)).toBe(identity(A));

        process.env.PAYOUT_FINDER_BONUS_PERCENT = '5';
        expect(identity(A)).not.toBe(identity(B));
        expect(identity(A)).not.toBe(identity(NEW));
        expect(identity(A)).toBe(identity(A));
        expect(identity(A)).toBe(createPayoutOutputIdentity(
            'pplns',
            payout(StratumV1Client.prototype, shared, A),
            A,
        ));

        const service: any = Object.create(StratumV1JobsService.prototype);
        service.cachedJobs = new Map();
        service.jobs = {};
        service.latestJobId = 1;
        const jobFor = (address: string) => service.getOrCreateJob(
            bitcoinjs.networks.bitcoin,
            payout(StratumV1Client.prototype, shared, address),
            template,
            identity(address),
            'pplns',
        ) as MiningJob;
        const jobA = jobFor(A);
        const jobB = jobFor(B);
        const jobNew = jobFor(NEW);
        expect(jobFor(A)).toBe(jobA);
        expect(new Set([jobA, jobB, jobNew]).size).toBe(3);
        const amounts = (job: MiningJob) => {
            const result: Record<string, number> = {};
            for (const output of job.cloneCoinbaseTransaction().outs.slice(0, -1)) {
                result[bitcoinjs.address.fromOutputScript(output.script, bitcoinjs.networks.bitcoin)] = output.value;
            }
            return result;
        };
        expect(amounts(jobA)[A]).toBe(15_625_000 + 176_437_500);
        expect(amounts(jobB)[B]).toBe(15_625_000 + 117_625_000);
        expect(amounts(jobNew)[NEW]).toBe(15_625_000);

        const owned = (address: string, job: MiningJob) =>
            (StratumV1Client.prototype as any).isOwnedSubmissionContext.call(
                { ...context(address), getPayoutIdentity: (StratumV1Client.prototype as any).getPayoutIdentity },
                { job, jobTemplate: template },
            );
        expect(owned(A, jobA)).toBe(true);
        expect(owned(B, jobA)).toBe(false);
    });

    it.each(['-1', '101', 'invalid', 'Infinity'])('rejects invalid bonus configuration %s', value => {
        process.env.PAYOUT_FINDER_BONUS_PERCENT = value;
        expect(() => buildPplnsPayoutInformation(snapshot([[A, 1]]), A, BLOCK)).toThrow();
    });

    it('reports the base PPLNS share before the conditional finder bonus', () => {
        const shared = snapshot([[A, 60], [B, 40]]);
        expect(buildPplnsBasePayoutInformation(shared, BLOCK)).toBe(shared);
        process.env.PAYOUT_FINDER_BONUS_PERCENT = '5';
        const base = Object.fromEntries(
            buildPplnsBasePayoutInformation(shared, BLOCK).map(output => [output.address, output.amountSats]),
        );
        expect(base).toEqual({
            [A]: 176_437_500,
            [B]: 117_625_000,
            [TREASURY]: 2_187_500,
            [FOUNDER]: 625_000,
        });
    });

    it('rejects a bonus and fee that together exceed the reward', () => {
        process.env.PAYOUT_FINDER_BONUS_PERCENT = '99.5';
        expect(() => buildPplnsPayoutInformation(snapshot([[A, 1]]), A, BLOCK)).toThrow();
    });

    it.each([B, NEW])('records the actual payouts when %s finds a block', async finder => {
        process.env.PAYOUT_FINDER_BONUS_PERCENT = '5';
        const shared = snapshot([[A, 60], [B, 40]]);
        const entries = shared.map(output => ({
            address: output.address,
            payoutSats: String(output.amountSats),
            balanceBeforeSats: '0',
            balanceAfterSats: '0',
            creditedDifficulty: output.address === A ? 60 : output.address === B ? 40 : 0,
            includedInCoinbase: true,
            rowType: 'coinbase',
        }));
        const history: Record<string, number> = {};
        const manager = {
            query: jest.fn(async (sql: string, params: any[]) => {
                if (sql.includes('FROM "payout_snapshot"')) {
                    return [{ id: '42', coinbaseValueSats: String(BLOCK) }];
                }
                if (sql.includes('FROM "payout_history"')) {
                    return [];
                }
                if (sql.includes('FROM "payout_snapshot_entry"')) {
                    return entries;
                }
                if (sql.includes('INSERT INTO "payout_history"')) {
                    history[params[3]] = Number(params[4]);
                }
                return [];
            }),
        };
        const service = new PayoutSnapshotService({
            transaction: async (callback: any) => callback(manager),
        } as any);
        await expect(service.finalizeSnapshotForBlock({
            payoutSnapshotId: '42',
            blockHeight: 900000,
            blockSubmissionResult: 'SUCCESS!',
            payoutMode: 'pplns',
            finderAddress: finder,
        })).resolves.toEqual(expect.objectContaining({ finalized: true }));
        expect(history).toEqual(decode(buildPplnsPayoutInformation(shared, finder, BLOCK)));
    });
});
