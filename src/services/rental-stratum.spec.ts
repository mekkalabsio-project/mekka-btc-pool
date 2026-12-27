import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as net from 'net';
import * as bitcoinjs from 'bitcoinjs-lib';
import { Subject } from 'rxjs';

import { buildPayoutDistribution } from '../ORM/payout-snapshot/payout-distribution';
import { MiningJob } from '../models/MiningJob';
import { StratumV1Client } from '../models/StratumV1Client';
import {
    parseRentalDifficultyConfig,
    parseRentalListeners,
    RentalDifficultyConfig,
    rentalWorkerMessageBucket,
} from '../models/rental-stratum';
import { PayoutMode } from '../types/payout-mode';
import { StratumV1Service } from './stratum-v1.service';

jest.mock('./bitcoin-rpc.service');
jest.mock('../models/validators/bitcoin-address.validator', () => ({
    IsBitcoinAddress() {
        return jest.fn();
    },
}));

// Synthetic test-only addresses derived from fixed byte patterns.
const synthetic = (n: number): string =>
    bitcoinjs.payments.p2wpkh({
        hash: Buffer.alloc(20, n),
        network: bitcoinjs.networks.bitcoin,
    }).address;
const MINER = synthetic(1);
const TREASURY = synthetic(2);
const FOUNDER = synthetic(3);
const OTHER = synthetic(4);
const REWARD = 312_500_000;
const START = 1_048_576;
const CEILING = 2 ** 36;
const NOW = 1_800_000_000_000;
const EN1 = '01020304';
const EN2 = '0102030405060708';

const sha = (data: Buffer): Buffer =>
    crypto
        .createHash('sha256')
        .update(crypto.createHash('sha256').update(data).digest())
        .digest();

class FakeSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    bytesRead = 0;
    bytesWritten = 0;
    remoteAddress = '127.0.0.1';
    messages: any[] = [];

    write(data: any, callback?: (error?: Error) => void): boolean {
        for (const line of data.toString().split('\n')) {
            if (line) this.messages.push(JSON.parse(line));
        }
        callback?.();
        return true;
    }
    setTimeout(): this {
        return this;
    }
    setKeepAlive(): this {
        return this;
    }
    setNoDelay(): this {
        return this;
    }
    end(): this {
        this.writableEnded = true;
        return this;
    }
    destroy(): this {
        this.destroyed = true;
        return this;
    }
}

describe('Rental hashpower support', () => {
    let savedEnv: NodeJS.ProcessEnv;
    let templates: Record<PayoutMode, any>;
    let jobs: Map<string, any>;
    let jobsService: any;
    let clients: StratumV1Client[];
    let clientService: any;
    let accounting: any;
    let rpc: any;
    let blocks: any;
    let snapshots: any;
    let service: StratumV1Service;
    let sv2: any;
    let nextId: number;

    const resetBucket = () => {
        (rentalWorkerMessageBucket as any).tokens = 1000;
        (rentalWorkerMessageBucket as any).updatedAt = Date.now();
    };

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(NOW);
        savedEnv = { ...process.env };
        for (const key of Object.keys(process.env)) {
            if (
                key.startsWith('RENTAL_') ||
                key.endsWith('_PORTS') ||
                key === 'API_PORT' ||
                key === 'API_PUBLIC_PORT' ||
                key === 'MASTER' ||
                key === 'API_ONLY'
            ) {
                delete process.env[key];
            }
        }
        Object.assign(process.env, {
            STRATUM_PORTS: '3333',
            PPLNS_STRATUM_PORTS: '3332',
            STRATUM_SECURE: 'false',
            API_PORT: '3334',
            PAYOUT_FEE_ADDRESS: TREASURY,
            PAYOUT_FEE_PERCENT: '0.90',
            PAYOUT_FOUNDER_FEE_ADDRESS: FOUNDER,
            PAYOUT_FOUNDER_FEE_PERCENT: '0.20',
            SOLO_FEE_ENABLED: 'true',
            PAYOUT_FINDER_BONUS_PERCENT: '5',
            PAYOUT_MIN_OUTPUT_SATS: '546',
        });
        resetBucket();
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        jest.spyOn(console, 'error').mockImplementation(() => undefined);

        const payoutOutputs = buildPayoutDistribution({
            addressWork: [
                {
                    address: OTHER,
                    creditedDifficulty: 100,
                    acceptedShareCount: 1,
                },
            ],
            balances: [],
            coinbaseValueSats: REWARD,
            feeAddress: TREASURY,
            feePercent: 0.9,
            founderFeeAddress: FOUNDER,
            founderFeePercent: 0.2,
            minOutputSats: 546,
            coinbaseWeightBudget: 26000,
        }).payoutOutputs.map((row) => ({
            address: row.address,
            amountSats: row.payoutSats,
        }));

        const makeTemplate = (mode: PayoutMode) => {
            const block = new bitcoinjs.Block();
            block.version = 0x20000000;
            block.prevHash = Buffer.alloc(32, 3);
            block.timestamp = NOW / 1000;
            block.bits = 0x17021709;
            block.witnessCommit = Buffer.alloc(32, 7);
            block.transactions = [];
            return {
                block,
                merkle_branch: [
                    Buffer.alloc(32, 8).toString('hex'),
                    Buffer.alloc(32, 9).toString('hex'),
                ],
                blockData: {
                    id: mode + '-template',
                    creation: NOW,
                    coinbasevalue: REWARD,
                    networkDifficulty: 1e14,
                    height: 900000,
                    tipKey: 'tip',
                    clearJobs: true,
                    isNewBlock: true,
                    jobType: 'full',
                    payoutMode: mode,
                    payoutSnapshotId: mode === 'pplns' ? '42' : undefined,
                    payoutOutputs: mode === 'pplns' ? payoutOutputs : undefined,
                    transactions: [],
                },
            };
        };
        templates = {
            solo: makeTemplate('solo'),
            pplns: makeTemplate('pplns'),
        };
        jobs = new Map();
        nextId = 1;
        jobsService = {
            sv1MiningJob$: new Subject(),
            sv1PrestageJob$: new Subject(),
            getLatestJobTemplate: jest.fn(
                (mode: PayoutMode) => templates[mode],
            ),
            getLatestPrestageJobTemplate: jest.fn(() => null),
            getNotifyHeaderFields: jest.fn(() => undefined),
            getOrCreateJob: jest.fn(
                (network, payout, template, identity, mode) => {
                    const job = new MiningJob(
                        network,
                        String(nextId++),
                        payout,
                        template,
                        {
                            payoutMode: mode,
                            payoutIdentity: identity,
                        },
                    );
                    jobs.set(job.jobId, {
                        job,
                        jobTemplate: template,
                        status: 'current',
                    });
                    return job;
                },
            ),
            getSubmissionContext: jest.fn((id: string) => jobs.get(id) ?? null),
        };
        clientService = {
            insert: jest.fn(async (data: any) => ({
                id: 'client-' + String(nextId++),
                bestDifficulty: 0,
                ...data,
            })),
            delete: jest.fn(async () => undefined),
            deleteAll: jest.fn(async () => undefined),
            updateBestDifficultyIfHigher: jest.fn(async () => undefined),
            updateHashRate: jest.fn(async () => undefined),
        };
        accounting = { recordAcceptedShare: jest.fn(async () => undefined) };
        rpc = {
            newSv1PrestageActivation$: new Subject(),
            SUBMIT_BLOCK: jest.fn(async () => null),
        };
        blocks = { save: jest.fn(async () => undefined) };
        snapshots = {
            finalizeSnapshotForBlock: jest.fn(async () => undefined),
        };
        sv2 = { ensureInitialized: jest.fn(), createClient: jest.fn() };
        clients = [];
        service = new StratumV1Service(
            rpc,
            clientService,
            {
                notifySubscribersBlockFound: jest.fn(async () => undefined),
            } as any,
            blocks,
            {
                get: (key: string) =>
                    key === 'NETWORK' ? 'mainnet' : process.env[key],
            } as any,
            jobsService,
            {
                updateBestDifficultyIfHigher: jest.fn(async () => undefined),
                resetBestDifficultyAndShares: jest.fn(async () => undefined),
            } as any,
            sv2,
            { refreshUserAgentReport: jest.fn(), deleteAll: jest.fn() } as any,
            accounting,
            undefined,
            snapshots,
        );
    });

    afterEach(async () => {
        for (const client of clients) await client.destroy();
        for (const client of (service as any).clients) await client.destroy();
        service.onModuleDestroy();
        process.env = savedEnv;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    const send = async (
        client: StratumV1Client,
        method: string,
        params?: any,
        id: number | string = 1,
    ) => {
        await (client as any).handleSocketData(
            Buffer.from(JSON.stringify({ id, method, params }) + '\n'),
        );
    };

    const connect = async (
        mode: PayoutMode = 'solo',
        rental = false,
        username = MINER + '.worker',
        password = 'x',
    ) => {
        const socket = new FakeSocket();
        const config: RentalDifficultyConfig | undefined = rental
            ? parseRentalDifficultyConfig()
            : undefined;
        const client: StratumV1Client = (service as any).createV1Client(
            socket,
            'sv1',
            mode,
            config,
        );
        jest.spyOn(client as any, 'getRandomHexString').mockReturnValue(EN1);
        clients.push(client);
        await send(
            client,
            'mining.configure',
            [
                ['version-rolling'],
                {
                    'version-rolling.mask': '1fffe000',
                    'version-rolling.min-bit-count': 16,
                },
            ],
            1,
        );
        await send(client, 'mining.subscribe', ['test-miner/1.0'], 2);
        await send(client, 'mining.authorize', [username, password], 3);
        // Initialization continues asynchronously after the authorization response.
        for (let i = 0; i < 20; i++) await Promise.resolve();
        return { client, socket };
    };

    const last = (socket: FakeSocket, method: string) =>
        [...socket.messages]
            .reverse()
            .find((message) => message.method === method);
    const difficulties = (socket: FakeSocket) =>
        socket.messages
            .filter((message) => message.method === 'mining.set_difficulty')
            .map((message) => message.params[0]);

    const decodeNotify = (notify: any, en1 = EN1, en2 = EN2): Buffer =>
        Buffer.from(notify.params[2] + en1 + en2 + notify.params[3], 'hex');

    const paid = (tx: bitcoinjs.Transaction): Record<string, number> => {
        const result: Record<string, number> = {};
        for (const output of tx.outs) {
            if (output.value > 0) {
                result[
                    bitcoinjs.address.fromOutputScript(
                        output.script,
                        bitcoinjs.networks.bitcoin,
                    )
                ] = output.value;
            }
        }
        return result;
    };

    let nonceCounter = 1;
    const submit = async (
        client: StratumV1Client,
        socket: FakeSocket,
        difficulty: number,
        en2 = EN2,
        versionBits: string | undefined = '00002000',
    ) => {
        const notify = last(socket, 'mining.notify');
        const hash =
            difficulty >= 1e15
                ? Buffer.alloc(32, 0)
                : DifficultyUtilsTarget(difficulty);
        const spy = jest
            .spyOn(client as any, 'calculateDifficulty')
            .mockImplementationOnce(() => ({
                submissionDifficulty: difficulty,
                submissionHash: hash.toString('hex'),
                hashBuffer: hash,
            }));
        const nonce = (nonceCounter++).toString(16).padStart(8, '0');
        const ntime = Math.max(
            Math.floor(Date.now() / 1000),
            parseInt(notify.params[7], 16),
        )
            .toString(16)
            .padStart(8, '0');
        const params = [MINER + '.worker', notify.params[0], en2, ntime, nonce];
        if (versionBits !== undefined) params.push(versionBits);
        const id = 100 + nonceCounter;
        await send(client, 'mining.submit', params, id);
        spy.mockRestore();
        return socket.messages.find((message) => message.id === id);
    };

    // Produce a unique little-endian hash at approximately the requested difficulty.
    const DifficultyUtilsTarget = (difficulty: number): Buffer => {
        const diffOne = BigInt('0xffff') << BigInt(208);
        const value =
            diffOne / BigInt(Math.max(1, Math.floor(difficulty))) -
            BigInt(nonceCounter);
        const out = Buffer.alloc(32);
        let remaining = value;
        for (let i = 0; i < 32; i++) {
            out[i] = Number(remaining & BigInt(255));
            remaining >>= BigInt(8);
        }
        return out;
    };

    describe('handshake', () => {
        it.each([
            ['solo', false],
            ['pplns', false],
            ['solo', true],
            ['pplns', true],
        ] as [PayoutMode, boolean][])(
            'negotiates BIP-320 and 8-byte extranonce2 on %s (rental=%s)',
            async (mode, rental) => {
                const { socket } = await connect(mode, rental);
                expect(socket.messages.find((m) => m.id === 1)).toEqual({
                    id: 1,
                    error: null,
                    result: {
                        'version-rolling': true,
                        'version-rolling.mask': '1fffe000',
                    },
                });
                expect(socket.messages.find((m) => m.id === 2).result).toEqual([
                    [['mining.notify', EN1]],
                    EN1,
                    8,
                ]);
                expect(socket.messages.find((m) => m.id === 3).result).toBe(
                    true,
                );
                expect(difficulties(socket)).toEqual([rental ? START : 100000]);
                expect(last(socket, 'mining.notify')).toBeDefined();
                expect(last(socket, 'mining.set_extranonce')).toBeUndefined();
            },
        );

        it('acknowledges mining.extranonce.subscribe and sends updates only to subscribers', async () => {
            const { client, socket } = await connect('solo', true);
            expect(await client.updateExtraNonce1('aabbccdd')).toBe(false);
            expect(last(socket, 'mining.set_extranonce')).toBeUndefined();

            await send(client, 'mining.extranonce.subscribe', [], 'xn-1');
            expect(socket.messages.find((m) => m.id === 'xn-1')).toEqual({
                id: 'xn-1',
                result: true,
                error: null,
            });
            expect(last(socket, 'mining.set_extranonce')).toBeUndefined();

            const before = socket.messages.length;
            expect(await client.updateExtraNonce1('aabbccdd')).toBe(true);
            expect(socket.messages[before]).toEqual({
                id: null,
                method: 'mining.set_extranonce',
                params: ['aabbccdd', 8],
            });
            expect(socket.messages[before + 1].method).toBe('mining.notify');
            expect(socket.messages[before + 1].params[8]).toBe(true);
        });

        it.each([
            ['username with worker', MINER + '.worker#xnsub', 'x', 'worker'],
            ['username without worker', MINER + '#xnsub', 'x', 'worker'],
            ['password', MINER + '.worker', 'x#xnsub', 'worker'],
        ])(
            'supports #xnsub in %s without changing the payout address',
            async (_name, username, password, worker) => {
                const { client, socket } = await connect(
                    'pplns',
                    true,
                    username,
                    password,
                );
                expect(clientService.insert).toHaveBeenCalledWith(
                    expect.objectContaining({
                        address: MINER,
                        clientName: worker,
                        payoutMode: 'pplns',
                    }),
                );
                expect(await client.updateExtraNonce1('aabbccdd')).toBe(true);
                expect(last(socket, 'mining.set_extranonce').params).toEqual([
                    'aabbccdd',
                    8,
                ]);
            },
        );

        it('supports the BIP-310 subscribe-extranonce extension', async () => {
            const { client, socket } = await connect();
            await send(
                client,
                'mining.configure',
                [['version-rolling', 'subscribe-extranonce'], {}],
                10,
            );
            expect(socket.messages.find((m) => m.id === 10).result).toEqual({
                'version-rolling': true,
                'version-rolling.mask': '1fffe000',
                'subscribe-extranonce': true,
            });
            expect(await client.updateExtraNonce1('aabbccdd')).toBe(true);
        });

        it('rejects malformed extranonce subscriptions and invalid updates', async () => {
            const { client, socket } = await connect();
            await send(
                client,
                'mining.extranonce.subscribe',
                ['unexpected'],
                11,
            );
            expect(socket.messages.find((m) => m.id === 11).result).toBeNull();
            expect(socket.messages.find((m) => m.id === 11).error[0]).toBe(20);
            expect(await client.updateExtraNonce1('aabbccdd')).toBe(false);
            await send(client, 'mining.extranonce.subscribe', [], 12);
            await expect(client.updateExtraNonce1('aa')).rejects.toThrow(
                'Invalid extranonce1',
            );
            await expect(client.updateExtraNonce1('zzzzzzzz')).rejects.toThrow(
                'Invalid extranonce1',
            );
        });
    });

    describe('8-byte extranonce2 coinbase and share verification', () => {
        it.each([
            0,
            16,
            17,
            127,
            128,
            900000,
            0x7fffff,
            0x800000,
            0x7fffffff,
            Number.MAX_SAFE_INTEGER,
        ])(
            'keeps the coinbase scriptSig within consensus limits at height %s',
            (height) => {
                const template = {
                    ...templates.solo,
                    blockData: { ...templates.solo.blockData, height },
                };
                const job = new MiningJob(
                    bitcoinjs.networks.bitcoin,
                    'height',
                    [{ address: MINER, percent: 100 }],
                    template,
                );
                const notify = JSON.parse(job.response(template));
                const coinbase = decodeNotify(notify, EN1, 'ffffffffffffffff');
                const tx = bitcoinjs.Transaction.fromBuffer(coinbase);
                expect(coinbase[41]).toBe(tx.ins[0].script.length);
                expect(tx.ins[0].script.length).toBeGreaterThanOrEqual(2);
                expect(tx.ins[0].script.length).toBeLessThanOrEqual(100);
                expect(tx.ins[0].script.subarray(-12).toString('hex')).toBe(
                    EN1 + 'ffffffffffffffff',
                );
            },
        );

        it.each(['solo', 'pplns'] as PayoutMode[])(
            'independently verifies the %s header, Merkle root, and submitted block',
            async (mode) => {
                templates[mode].block.bits = 0x207fffff;
                const { client, socket } = await connect(mode, true);
                const notify = last(socket, 'mining.notify');
                const coinbase = decodeNotify(notify);
                let merkle = sha(coinbase);
                for (const branch of notify.params[4]) {
                    merkle = sha(
                        Buffer.concat([merkle, Buffer.from(branch, 'hex')]),
                    );
                }
                const expected = Buffer.alloc(80);
                expected.writeUInt32LE(0x20002000, 0);
                templates[mode].block.prevHash.copy(expected, 4);
                merkle.copy(expected, 36);
                expected.writeUInt32LE(NOW / 1000, 68);
                expected.writeUInt32LE(0x207fffff, 72);
                expected.writeUInt32LE(0x12345678, 76);

                const context = jobs.get(notify.params[0]);
                expect(
                    context.job.buildHeaderBuffer(
                        templates[mode],
                        0x2000,
                        0x12345678,
                        EN1,
                        EN2,
                        NOW / 1000,
                        0x1fffe000,
                    ),
                ).toEqual(expected);

                const different = context.job.buildCoinbaseMerkleRoot(
                    EN1,
                    '0102030405060709',
                );
                expect(different.equals(merkle)).toBe(false);

                await send(
                    client,
                    'mining.submit',
                    [
                        MINER + '.worker',
                        notify.params[0],
                        EN2,
                        (NOW / 1000).toString(16),
                        '12345678',
                        '00002000',
                    ],
                    20,
                );
                expect(rpc.SUBMIT_BLOCK).toHaveBeenCalledTimes(1);
                const submitted = bitcoinjs.Block.fromHex(
                    rpc.SUBMIT_BLOCK.mock.calls[0][0],
                );
                expect(submitted.merkleRoot).toEqual(merkle);
                expect(
                    submitted.transactions[0].ins[0].script
                        .subarray(-12)
                        .toString('hex'),
                ).toBe(EN1 + EN2);
                expect(submitted.version >>> 0).toBe(0x20002000);
                expect(accounting.recordAcceptedShare).toHaveBeenCalledWith(
                    expect.objectContaining({
                        payoutMode: mode,
                        extraNonce2: EN2,
                        isBlockCandidate: true,
                    }),
                );
            },
        );

        it('rejects a real hash below the rental difficulty', async () => {
            const { client, socket } = await connect('solo', true);
            const notify = last(socket, 'mining.notify');
            await send(
                client,
                'mining.submit',
                [
                    MINER,
                    notify.params[0],
                    EN2,
                    (NOW / 1000).toString(16),
                    '00000001',
                    '00002000',
                ],
                21,
            );
            expect(socket.messages.find((m) => m.id === 21).error[0]).toBe(23);
            expect(accounting.recordAcceptedShare).not.toHaveBeenCalled();
        });

        it.each([
            '01020304',
            '01020304050607',
            '010203040506070809',
            '01020304050607zz',
        ])('rejects malformed extranonce2 %s', async (en2) => {
            const { client, socket } = await connect('solo', true);
            const response = await submit(client, socket, START * 2, en2);
            expect(response.result).toBeNull();
            expect(response.error[1]).toBe('Mining Submit validation error');
            expect(accounting.recordAcceptedShare).not.toHaveBeenCalled();
        });

        it('rejects version bits outside BIP-320 and duplicate shares', async () => {
            const { client, socket } = await connect('solo', true);
            const invalid = await submit(
                client,
                socket,
                START * 2,
                EN2,
                '20000000',
            );
            expect(invalid.error[1]).toBe('Invalid version mask');

            const hash = DifficultyUtilsTarget(START * 2);
            const spy = jest
                .spyOn(client as any, 'calculateDifficulty')
                .mockReturnValue({
                    submissionDifficulty: START * 2,
                    submissionHash: hash.toString('hex'),
                    hashBuffer: hash,
                });
            const notify = last(socket, 'mining.notify');
            const params = [
                MINER,
                notify.params[0],
                EN2,
                (NOW / 1000).toString(16),
                '00000002',
                '00002000',
            ];
            await send(client, 'mining.submit', params, 30);
            await send(client, 'mining.submit', params, 31);
            spy.mockRestore();
            expect(socket.messages.find((m) => m.id === 30).result).toBe(true);
            expect(socket.messages.find((m) => m.id === 31).error[0]).toBe(22);
            expect(accounting.recordAcceptedShare).toHaveBeenCalledTimes(1);
        });

        it('verifies shares with the updated extranonce1 and accepts previous ones only during grace', async () => {
            const { client, socket } = await connect('solo', true);
            await send(client, 'mining.extranonce.subscribe', [], 40);
            await client.updateExtraNonce1('aabbccdd');
            const notify = last(socket, 'mining.notify');
            const context = jobs.get(notify.params[0]);

            const headerFor = (en1: string, nonce: number) =>
                context.job.buildHeaderBuffer(
                    context.jobTemplate,
                    0x2000,
                    nonce,
                    en1,
                    EN2,
                    parseInt(notify.params[7], 16),
                    0x1fffe000,
                );
            const validHash = DifficultyUtilsTarget(START * 2);
            const invalidHash = Buffer.alloc(32, 0xff);
            let acceptedHeader = headerFor(EN1, 3);
            jest.spyOn(client as any, 'calculateDifficulty').mockImplementation(
                (...args: any[]) => {
                    const hash = (args[0] as Buffer).equals(acceptedHeader)
                        ? validHash
                        : invalidHash;
                    return {
                        submissionDifficulty: START * 2,
                        submissionHash: '',
                        hashBuffer: hash,
                    };
                },
            );
            const params = (nonce: number) => [
                MINER,
                notify.params[0],
                EN2,
                notify.params[7],
                nonce.toString(16).padStart(8, '0'),
                '00002000',
            ];
            await send(client, 'mining.submit', params(3), 41);
            expect(socket.messages.find((m) => m.id === 41).result).toBe(true);

            acceptedHeader = headerFor('aabbccdd', 4);
            DifficultyUtilsTarget(START * 3).copy(validHash);
            await send(client, 'mining.submit', params(4), 42);
            expect(socket.messages.find((m) => m.id === 42).result).toBe(true);

            jest.setSystemTime(NOW + 10_001);
            acceptedHeader = headerFor(EN1, 5);
            await send(client, 'mining.submit', params(5), 43);
            expect(socket.messages.find((m) => m.id === 43).error[0]).toBe(23);
        });
    });

    describe('rental listener routing', () => {
        it('keeps rental listeners disabled by default', async () => {
            const start = jest
                .spyOn(service as any, 'startSocketServer')
                .mockImplementation(() => undefined);
            await service.onModuleInit();
            jest.advanceTimersByTime(10000);
            expect(start.mock.calls).toEqual([
                [3333, 'solo'],
                [3332, 'pplns'],
            ]);
            expect(parseRentalListeners()).toEqual([]);
        });

        it('starts configured rental listeners and preserves their policy after backpressure', async () => {
            process.env.RENTAL_SOLO_STRATUM_PORT = '3343';
            process.env.RENTAL_PPLNS_STRATUM_PORT = '3342';
            const bound: number[] = [];
            jest.spyOn(net.Server.prototype, 'listen').mockImplementation(
                function (this: net.Server, ...args: any[]) {
                    bound.push(args[0]);
                    return this;
                } as any,
            );
            await service.onModuleInit();
            jest.advanceTimersByTime(10000);
            expect(bound).toEqual([3333, 3332, 3343, 3342]);

            const listeners = (service as any).listeners;
            for (const listener of listeners) {
                listener.server.close = jest.fn();
            }
            (service as any).pauseAccepting(3000, 100);
            (service as any).resumeAccepting(0, 100);
            expect(bound.slice(4)).toEqual([3333, 3332, 3343, 3342]);

            const expected: [number, PayoutMode, number][] = [
                [3333, 'solo', 100000],
                [3332, 'pplns', 100000],
                [3343, 'solo', START],
                [3342, 'pplns', START],
            ];
            for (const [port, mode, difficulty] of expected) {
                const listener = listeners.find(
                    (entry: any) => entry.port === port,
                );
                const socket = new FakeSocket();
                listener.server.emit('connection', socket);
                const messages = [
                    {
                        id: 1,
                        method: 'mining.subscribe',
                        params: ['rental-test'],
                    },
                    {
                        id: 2,
                        method: 'mining.authorize',
                        params: [MINER + '.worker', 'x'],
                    },
                ];
                socket.emit(
                    'data',
                    Buffer.from(
                        messages.map((m) => JSON.stringify(m)).join('\n') +
                            '\n',
                    ),
                );
                for (let i = 0; i < 30; i++) await Promise.resolve();
                await jest.advanceTimersByTimeAsync(0);
                for (let i = 0; i < 30; i++) await Promise.resolve();

                expect(difficulties(socket)).toEqual([difficulty]);
                const tx = bitcoinjs.Transaction.fromBuffer(
                    decodeNotify(last(socket, 'mining.notify')),
                );
                if (mode === 'solo') {
                    expect(paid(tx)).toEqual({
                        [MINER]: 309_687_500,
                        [TREASURY]: 2_187_500,
                        [FOUNDER]: 625_000,
                    });
                } else {
                    expect(paid(tx)).toEqual({
                        [OTHER]: 294_062_500,
                        [MINER]: 15_625_000,
                        [TREASURY]: 2_187_500,
                        [FOUNDER]: 625_000,
                    });
                }
                const client = [...(service as any).clients].find(
                    (c: any) => c.socket === socket,
                ) as StratumV1Client;
                const response = await submit(client, socket, difficulty * 2);
                expect(response.result).toBe(true);
                expect(accounting.recordAcceptedShare).toHaveBeenLastCalledWith(
                    expect.objectContaining({
                        payoutMode: mode,
                        creditedDifficulty: difficulty,
                    }),
                );
            }
        });

        it('closes non-SV1 connections on rental listeners', async () => {
            const server: net.Server = (service as any).createSocketServer(
                'solo',
                parseRentalDifficultyConfig(),
            );
            const socket = new FakeSocket();
            server.emit('connection', socket);
            socket.emit('data', Buffer.from([0, 1, 2, 3, 4, 5]));
            await Promise.resolve();
            await Promise.resolve();
            expect(socket.writableEnded).toBe(true);
            expect(sv2.createClient).not.toHaveBeenCalled();
        });

        it('enables PPLNS templates when only the PPLNS rental listener is configured', () => {
            delete process.env.PPLNS_STRATUM_PORTS;
            const actual = jest.requireActual('./bitcoin-rpc.service');
            const check = () =>
                actual.BitcoinRpcService.prototype.hasConfiguredPplnsListeners.call(
                    {
                        configService: {
                            get: (key: string) => process.env[key],
                        },
                    },
                );
            expect(check()).toBe(false);
            process.env.RENTAL_PPLNS_STRATUM_PORT = '3342';
            expect(check()).toBe(true);
        });

        it('supports enabling only one rental mode', () => {
            expect(
                parseRentalListeners({ RENTAL_PPLNS_STRATUM_PORT: '3342' }),
            ).toEqual([
                expect.objectContaining({ port: 3342, payoutMode: 'pplns' }),
            ]);
        });

        it.each([
            { RENTAL_SOLO_STRATUM_PORT: '3334' },
            { RENTAL_SOLO_STRATUM_PORT: '3333', STRATUM_PORTS: '3333' },
            { RENTAL_PPLNS_STRATUM_PORT: '3332', PPLNS_STRATUM_PORTS: '3332' },
            {
                RENTAL_SOLO_STRATUM_PORT: '3343',
                RENTAL_PPLNS_STRATUM_PORT: '3343',
            },
            { RENTAL_SOLO_STRATUM_PORT: '8443', API_PORT: '8443' },
            {
                RENTAL_SOLO_STRATUM_PORT: '4333',
                STRATUM_SECURE: 'true',
                SECURE_STRATUM_PORTS: '4333',
            },
            { RENTAL_SOLO_STRATUM_PORT: '3343,3344' },
            { RENTAL_SOLO_STRATUM_PORT: '0' },
            { RENTAL_SOLO_STRATUM_PORT: '65536' },
            { RENTAL_SOLO_STRATUM_PORT: '3343abc' },
        ])('rejects conflicting or invalid rental ports: %j', (env) => {
            expect(() => parseRentalListeners(env)).toThrow();
        });

        it.each([
            { RENTAL_STRATUM_START_DIFFICULTY: '100000' },
            { RENTAL_STRATUM_MIN_DIFFICULTY: '1000' },
            { RENTAL_STRATUM_MAX_DIFFICULTY: '1000000' },
            { RENTAL_STRATUM_MAX_DIFFICULTY: 'Infinity' },
            { RENTAL_STRATUM_TARGET_SHARE_SECONDS: '0' },
            {
                RENTAL_STRATUM_START_DIFFICULTY: '2097152',
                RENTAL_STRATUM_MAX_DIFFICULTY: '1048576',
            },
        ])('rejects unsafe difficulty configuration: %j', (env) => {
            expect(() => parseRentalDifficultyConfig(env)).toThrow();
        });

        it('fails startup immediately on a rental port conflict', async () => {
            process.env.RENTAL_SOLO_STRATUM_PORT = '3334';
            await expect(service.onModuleInit()).rejects.toThrow(
                'conflicts with internal API',
            );
        });
    });

    describe('rental vardiff', () => {
        it.each([10, 50, 100])(
            'ramps a %s PH/s burst through the client and settles near the target',
            async (ph) => {
                const { client, socket } = await connect('solo', true);
                const hashesPerSecond = ph * 1e15;
                let elapsedMs = 0;
                let count = 0;
                while (elapsedMs < 600_000) {
                    const difficulty = (client as any)
                        .sessionDifficulty as number;
                    elapsedMs +=
                        ((difficulty * 4294967296) / hashesPerSecond) * 1000;
                    jest.setSystemTime(NOW + Math.round(elapsedMs));
                    const response = await submit(client, socket, difficulty);
                    expect(response.result).toBe(true);
                    count++;
                    if (count === 4) {
                        expect(
                            (client as any).sessionDifficulty,
                        ).toBeGreaterThan(START);
                    }
                }
                const finalDifficulty = (client as any)
                    .sessionDifficulty as number;
                const target = (hashesPerSecond * 30) / 4294967296;
                expect(finalDifficulty).toBeGreaterThanOrEqual(target * 0.9);
                expect(finalDifficulty).toBeLessThanOrEqual(target * 2.2);
                expect(finalDifficulty).toBeLessThanOrEqual(CEILING);
                expect(difficulties(socket).length).toBeLessThanOrEqual(3);
                expect(last(socket, 'mining.notify').params[8]).toBe(false);
                expect(socket.destroyed).toBe(false);
            },
        );

        it('caps difficulty at the ceiling even for extreme bursts', async () => {
            const { client, socket } = await connect('pplns', true);
            for (let i = 0; i < 12; i++) {
                const response = await submit(
                    client,
                    socket,
                    (client as any).sessionDifficulty,
                );
                expect(response.result).toBe(true);
            }
            expect((client as any).sessionDifficulty).toBe(CEILING);
            expect(Math.max(...difficulties(socket))).toBe(CEILING);
        });

        it('accepts in-flight shares at the previous difficulty for ten seconds', async () => {
            const { client, socket } = await connect('solo', true);
            for (let i = 0; i < 4; i++) {
                jest.setSystemTime(NOW + (i + 1) * 100);
                await submit(client, socket, START);
            }
            expect((client as any).sessionDifficulty).toBeGreaterThan(START);

            jest.setSystemTime(NOW + 5000);
            expect((await submit(client, socket, START)).result).toBe(true);
            expect(accounting.recordAcceptedShare).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    creditedDifficulty: START,
                }),
            );

            jest.setSystemTime(NOW + 10_401);
            const expired = await submit(client, socket, START);
            expect(expired.error[0]).toBe(23);
        });

        it('lowers difficulty slowly and never below the rental floor', async () => {
            const { client, socket } = await connect('solo', true);
            for (let i = 0; i < 4; i++) {
                jest.setSystemTime(NOW + (i + 1) * 1000);
                await submit(client, socket, START);
            }
            const raised = (client as any).sessionDifficulty;
            jest.setSystemTime(NOW + 60_000);
            await (client as any).checkDifficulty();
            expect((client as any).sessionDifficulty).toBe(raised);

            for (let i = 1; i <= 30; i++) {
                jest.setSystemTime(NOW + 60_000 + i * 300_000);
                await (client as any).checkDifficulty();
            }
            expect((client as any).sessionDifficulty).toBe(START);
            expect(Math.min(...difficulties(socket))).toBe(START);
        });

        it.each([
            ['suggest low', 'mining.suggest_difficulty', [1], START],
            ['suggest high', 'mining.suggest_difficulty', [2 ** 32], 2 ** 32],
        ] as [string, string, number[], number][])(
            'clamps %s',
            async (_name, method, params, expected) => {
                const { client } = await connect('solo', true);
                await send(client, method, params, 50);
                expect((client as any).sessionDifficulty).toBe(expected);
            },
        );

        it('clamps password-requested difficulty and honors custom bounds', async () => {
            process.env.RENTAL_STRATUM_MAX_DIFFICULTY = String(2 ** 24);
            const high = await connect('solo', true, MINER, 'd=4294967296');
            expect(difficulties(high.socket)).toEqual([2 ** 24]);
            const low = await connect('solo', true, MINER, 'd=1');
            expect(difficulties(low.socket)).toEqual([START]);
        });

        it('does not raise difficulty for rejected low-difficulty shares', async () => {
            const { client, socket } = await connect('solo', true);
            for (let i = 0; i < 8; i++) {
                const response = await submit(client, socket, START / 2);
                expect(response.error[0]).toBe(23);
            }
            expect(difficulties(socket)).toEqual([START]);
        });

        it('disconnects a flooding rental connection before processing excess messages', async () => {
            const { client, socket } = await connect('solo', true);
            const handler = jest.spyOn(client as any, 'handleMessage');
            const flood =
                Array.from({ length: 250 }, (_, i) =>
                    JSON.stringify({
                        id: 1000 + i,
                        method: 'mining.extranonce.subscribe',
                        params: [],
                    }),
                ).join('\n') + '\n';
            await (client as any).handleSocketData(Buffer.from(flood));
            expect(socket.destroyed).toBe(true);
            expect(handler).toHaveBeenCalledTimes(197);
        });

        it('enforces the shared per-worker rental message limit', async () => {
            const { client, socket } = await connect('pplns', true);
            (rentalWorkerMessageBucket as any).tokens = 0;
            await send(client, 'mining.extranonce.subscribe', [], 60);
            expect(socket.destroyed).toBe(true);

            const standard = await connect('solo', false);
            expect(standard.socket.destroyed).toBe(false);
        });

        it('refills the rental rate limit over time', async () => {
            const { client, socket } = await connect('solo', true);
            for (let batch = 0; batch < 5; batch++) {
                for (let i = 0; i < 20; i++) {
                    await send(
                        client,
                        'mining.extranonce.subscribe',
                        [],
                        100 + i,
                    );
                }
                jest.setSystemTime(Date.now() + 1000);
            }
            expect(socket.destroyed).toBe(false);
        });
    });
});
