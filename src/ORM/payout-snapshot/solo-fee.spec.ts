import * as bitcoinjs from 'bitcoinjs-lib';

import { MockRecording1 } from '../../../test/models/MockRecording1';
import { MiningJob } from '../../models/MiningJob';
import { StratumV1Client } from '../../models/StratumV1Client';
import { StratumV2Client } from '../../models/StratumV2Client';
import { buildPayoutDistribution } from './payout-distribution';
import { buildSoloPayoutInformation } from './solo-fee';

jest.mock('../../services/bitcoin-rpc.service');

// Synthetic test-only addresses derived from fixed byte patterns.
const synthetic = (n: number) => bitcoinjs.payments.p2wpkh({
    hash: Buffer.alloc(20, n),
    network: bitcoinjs.networks.bitcoin,
}).address;
const MINER = synthetic(1);
const TREASURY = synthetic(2);
const FOUNDER = synthetic(3);

const KEYS = [
    'SOLO_FEE_ENABLED',
    'PAYOUT_FEE_ADDRESS',
    'PAYOUT_FEE_PERCENT',
    'PAYOUT_FOUNDER_FEE_ADDRESS',
    'PAYOUT_FOUNDER_FEE_PERCENT',
    'PAYOUT_MIN_OUTPUT_SATS',
];

describe('Solo fee split', () => {
    let saved: Record<string, string | undefined>;

    beforeEach(() => {
        saved = {};
        for (const key of KEYS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
        process.env.PAYOUT_FEE_ADDRESS = TREASURY;
        process.env.PAYOUT_FEE_PERCENT = '0.90';
        process.env.PAYOUT_FOUNDER_FEE_ADDRESS = FOUNDER;
        process.env.PAYOUT_FOUNDER_FEE_PERCENT = '0.20';
    });

    afterEach(() => {
        for (const key of KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    const clients = [
        { name: 'Stratum V1', proto: StratumV1Client.prototype },
        { name: 'Stratum V2', proto: StratumV2Client.prototype },
    ];

    const templateFor = (reward: number) => ({
        blockData: { id: 'solo-fee-test', height: 900000, coinbasevalue: reward, payoutMode: 'solo' },
        block: {
            prevHash: Buffer.alloc(32, 1),
            witnessCommit: Buffer.alloc(32, 7),
            version: 1,
            timestamp: parseInt(MockRecording1.TIME, 16),
        },
        merkle_branch: [],
    }) as any;

    const payout = (proto: any, reward: number, miner = MINER, mode = 'solo', template = templateFor(reward)) =>
        proto.getPayoutInformation.call({ payoutMode: mode }, template, miner);

    const decode = (outputs: any[], reward: number) => {
        const job = new MiningJob(bitcoinjs.networks.bitcoin, '1', outputs, templateFor(reward));
        return bitcoinjs.Transaction.fromBuffer(Buffer.concat([
            job.getCoinbasePrefixBuffer(),
            Buffer.alloc(12),
            job.getCoinbaseSuffixBuffer(),
        ]));
    };

    const verify = (tx: bitcoinjs.Transaction, reward: number) => {
        const witness = tx.outs[tx.outs.length - 1];
        expect(witness.value).toBe(0);
        expect(Buffer.from(witness.script).toString('hex')).toBe(
            '6a24aa21a9ed' + Buffer.alloc(32, 7).toString('hex'),
        );
        const paid = tx.outs.slice(0, -1).map(output => {
            expect(output.value).toBeGreaterThan(0);
            return {
                address: bitcoinjs.address.fromOutputScript(output.script, bitcoinjs.networks.bitcoin),
                amountSats: output.value,
            };
        });
        expect(new Set(paid.map(output => output.address)).size).toBe(paid.length);
        expect(tx.outs.reduce((sum, output) => sum + output.value, 0)).toBe(reward);
        return paid;
    };

    describe.each(clients)('$name', ({ proto }) => {
        it.each([undefined, '', 'false', '0', 'no'])('pays 100% to the miner when SOLO_FEE_ENABLED is %s', flag => {
            if (flag !== undefined) {
                process.env.SOLO_FEE_ENABLED = flag;
            }
            const outputs = payout(proto, 312_500_000);
            expect(outputs).toEqual([{ address: MINER, percent: 100 }]);
            expect(verify(decode(outputs, 312_500_000), 312_500_000)).toEqual([
                { address: MINER, amountSats: 312_500_000 },
            ]);
        });

        it('splits 0.90% into exact miner, treasury, and founder outputs', () => {
            process.env.SOLO_FEE_ENABLED = 'true';
            const reward = 312_500_000;
            expect(verify(decode(payout(proto, reward), reward), reward)).toEqual([
                { address: MINER, amountSats: 309_687_500 },
                { address: TREASURY, amountSats: 2_187_500 },
                { address: FOUNDER, amountSats: 625_000 },
            ]);
        });

        it.each([312_500_001, 312_500_999, 313_123_457, 156_250_003])(
            'matches PPLNS integer rounding for reward %s',
            reward => {
                process.env.SOLO_FEE_ENABLED = 'true';
                const paid = verify(decode(payout(proto, reward), reward), reward);
                const founder = Number(BigInt(reward) * 2000n / 1_000_000n);
                const exactTotalFee = Number(BigInt(reward) * 9000n / 1_000_000n);
                expect(paid).toEqual([
                    { address: MINER, amountSats: reward - exactTotalFee },
                    { address: TREASURY, amountSats: exactTotalFee - founder },
                    { address: FOUNDER, amountSats: founder },
                ]);

                const pplns = buildPayoutDistribution({
                    addressWork: [{ address: MINER, creditedDifficulty: 1, acceptedShareCount: 1 }],
                    balances: [],
                    coinbaseValueSats: reward,
                    feeAddress: TREASURY,
                    feePercent: 0.9,
                    founderFeeAddress: FOUNDER,
                    founderFeePercent: 0.2,
                    minOutputSats: 546,
                    coinbaseWeightBudget: 26000,
                });
                const sorted = (rows: { address: string; amountSats: number }[]) =>
                    [...rows].sort((a, b) => a.address.localeCompare(b.address));
                expect(sorted(paid)).toEqual(sorted(pplns.payoutOutputs.map(row => ({
                    address: row.address,
                    amountSats: row.payoutSats,
                }))));
            },
        );

        it('merges the miner output when the miner is the treasury', () => {
            process.env.SOLO_FEE_ENABLED = 'true';
            const reward = 312_500_000;
            expect(verify(decode(payout(proto, reward, TREASURY), reward), reward)).toEqual([
                { address: TREASURY, amountSats: 311_875_000 },
                { address: FOUNDER, amountSats: 625_000 },
            ]);
        });

        it('merges the miner output when the miner is the founder', () => {
            process.env.SOLO_FEE_ENABLED = 'true';
            const reward = 312_500_000;
            expect(verify(decode(payout(proto, reward, FOUNDER), reward), reward)).toEqual([
                { address: FOUNDER, amountSats: 310_312_500 },
                { address: TREASURY, amountSats: 2_187_500 },
            ]);
        });

        it('leaves PPLNS snapshot payouts unchanged', () => {
            process.env.SOLO_FEE_ENABLED = 'true';
            const template = templateFor(312_500_000);
            template.blockData.payoutMode = 'pplns';
            const snapshot = [{ address: MINER, amountSats: 312_500_000 }];
            template.blockData.payoutOutputs = snapshot;
            expect(payout(proto, 312_500_000, MINER, 'pplns', template)).toBe(snapshot);
            delete template.blockData.payoutOutputs;
            expect(payout(proto, 312_500_000, MINER, 'pplns', template)).toBeNull();
        });
    });

    it('merges treasury and founder when they use the same address', () => {
        process.env.SOLO_FEE_ENABLED = 'true';
        process.env.PAYOUT_FOUNDER_FEE_ADDRESS = TREASURY;
        const reward = 312_500_000;
        expect(verify(decode(buildSoloPayoutInformation(MINER, reward), reward), reward)).toEqual([
            { address: MINER, amountSats: 309_687_500 },
            { address: TREASURY, amountSats: 2_812_500 },
        ]);
        expect(verify(decode(buildSoloPayoutInformation(TREASURY, reward), reward), reward)).toEqual([
            { address: TREASURY, amountSats: reward },
        ]);
    });

    it('merges equivalent uppercase Bech32 addresses', () => {
        process.env.SOLO_FEE_ENABLED = 'true';
        const reward = 312_500_000;
        expect(buildSoloPayoutInformation(TREASURY.toUpperCase(), reward)).toEqual([
            { address: TREASURY.toUpperCase(), amountSats: 311_875_000 },
            { address: FOUNDER, amountSats: 625_000 },
        ]);
    });

    it('clamps the founder slice and handles dust like PPLNS', () => {
        process.env.SOLO_FEE_ENABLED = 'true';
        process.env.PAYOUT_FOUNDER_FEE_PERCENT = '5';
        expect(buildSoloPayoutInformation(MINER, 312_500_000)).toEqual([
            { address: MINER, amountSats: 309_687_500 },
            { address: FOUNDER, amountSats: 2_812_500 },
        ]);
        process.env.PAYOUT_FOUNDER_FEE_PERCENT = '0.20';
        expect(buildSoloPayoutInformation(MINER, 10_000)).toEqual([{ address: MINER, percent: 100 }]);
        expect(buildSoloPayoutInformation(MINER, 100_000)).toEqual([
            { address: MINER, amountSats: 99_100 },
            { address: TREASURY, amountSats: 900 },
        ]);
    });

    it('supports a single fee output and a zero fee', () => {
        process.env.SOLO_FEE_ENABLED = 'true';
        delete process.env.PAYOUT_FOUNDER_FEE_ADDRESS;
        delete process.env.PAYOUT_FOUNDER_FEE_PERCENT;
        expect(buildSoloPayoutInformation(MINER, 312_500_000)).toEqual([
            { address: MINER, amountSats: 309_687_500 },
            { address: TREASURY, amountSats: 2_812_500 },
        ]);
        process.env.PAYOUT_FEE_PERCENT = '0';
        expect(buildSoloPayoutInformation(MINER, 312_500_000)).toEqual([{ address: MINER, percent: 100 }]);
    });

    it.each(['-1', '101', 'invalid'])('rejects invalid enabled fee %s', value => {
        process.env.SOLO_FEE_ENABLED = 'true';
        process.env.PAYOUT_FEE_PERCENT = value;
        expect(() => buildSoloPayoutInformation(MINER, 312_500_000)).toThrow();
    });

    it('rejects an enabled fee without a fee address', () => {
        process.env.SOLO_FEE_ENABLED = 'true';
        delete process.env.PAYOUT_FEE_ADDRESS;
        expect(() => buildSoloPayoutInformation(MINER, 312_500_000)).toThrow();
    });
});
