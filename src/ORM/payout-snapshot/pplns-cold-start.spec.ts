import { buildPplnsColdStartPayoutInformation } from './finder-bonus';
import { PayoutSnapshotService } from './payout-snapshot.service';
import { BitcoinRpcService } from '../../services/bitcoin-rpc.service';
import { IBlockTemplate } from '../../models/bitcoin-rpc/IBlockTemplate';

describe('PPLNS cold-start bootstrap', () => {
    const originalCoin = process.env.COIN;
    const originalNetwork = process.env.NETWORK;

    afterEach(() => {
        if (originalCoin == null) delete process.env.COIN;
        else process.env.COIN = originalCoin;
        if (originalNetwork == null) delete process.env.NETWORK;
        else process.env.NETWORK = originalNetwork;
    });

    it('splits BCH cold-start block reward between finder and pool fee', () => {
        process.env.COIN = 'BCH';
        process.env.NETWORK = 'regtest';
        const finder = 'bchreg:qrxnzl9t3he8jstun0y95h98ke3uvl65wgc7f398xn';
        const fee = 'bchreg:qraslvsn4dh5mk4cyax0elvpkz2uhgwjqyy4me3pxl';

        const outputs = buildPplnsColdStartPayoutInformation(finder, 5_000_000_000, {
            PAYOUT_FEE_ADDRESS: fee,
            PAYOUT_FEE_PERCENT: '0.90',
            PAYOUT_FOUNDER_FEE_PERCENT: '0',
            SOLO_FEE_ENABLED: 'false',
        });

        expect(outputs).toEqual([
            { address: finder, amountSats: 4_955_000_000 },
            { address: fee, amountSats: 45_000_000 },
        ]);
    });

    it('merges finder and fee outputs when they are the same CashAddr', () => {
        process.env.COIN = 'BCH';
        process.env.NETWORK = 'regtest';
        const addr = 'bchreg:qraslvsn4dh5mk4cyax0elvpkz2uhgwjqyy4me3pxl';

        const outputs = buildPplnsColdStartPayoutInformation(addr.toUpperCase(), 5_000_000_000, {
            PAYOUT_FEE_ADDRESS: addr,
            PAYOUT_FEE_PERCENT: '0.90',
        });

        expect(outputs).toEqual([
            { address: addr.toUpperCase(), amountSats: 5_000_000_000 },
        ]);
    });

    it('detects cold start only when zero finalized PPLNS rollup batches exist and fails closed on DB error', async () => {
        const emptyDataSource = { query: jest.fn().mockResolvedValue([]) } as any;
        const nonemptyDataSource = { query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) } as any;
        const brokenDataSource = { query: jest.fn().mockRejectedValue(new Error('db down')) } as any;

        await expect(new PayoutSnapshotService(emptyDataSource).isColdStartWindow()).resolves.toBe(true);
        await expect(new PayoutSnapshotService(nonemptyDataSource).isColdStartWindow()).resolves.toBe(false);
        await expect(new PayoutSnapshotService(brokenDataSource).isColdStartWindow()).resolves.toBe(false);
    });

    it('publishes a cold-start PPLNS template when window is empty and upgrades on periodic refresh once rolled up', async () => {
        const template: IBlockTemplate = {
            version: 0x20000000,
            rules: [],
            vbavailable: {},
            vbrequired: 0,
            previousblockhash: '11'.repeat(32),
            transactions: [],
            coinbaseaux: {},
            coinbasevalue: 5_000_000_000,
            longpollid: 'lp-1',
            target: '7fffff' + '00'.repeat(29),
            mintime: 1700000000,
            mutable: ['time', 'transactions', 'prevblock'],
            capabilities: ['proposal'],
            noncerange: '00000000ffffffff',
            sigoplimit: 80000,
            sizelimit: 32000000,
            weightlimit: 0,
            curtime: 1700000010,
            bits: '207fffff',
            height: 111,
            default_witness_commitment: '6a24aa21a9ed' + '00'.repeat(32),
        };

        const stored: IBlockTemplate[] = [];
        const redis = {
            setBlockTemplate: jest.fn(async (_h: number, t: IBlockTemplate) => { stored.push(t); }),
            publishBlockTemplateUpdate: jest.fn().mockResolvedValue(undefined),
            setLegacyBlockTemplate: jest.fn().mockResolvedValue(undefined),
            setLatestMiningInfo: jest.fn().mockResolvedValue(undefined),
            publishMiningInfoUpdate: jest.fn().mockResolvedValue(undefined),
            setLatestSv1PrestageUpdate: jest.fn().mockResolvedValue(undefined),
            publishSv1PrestageUpdate: jest.fn().mockResolvedValue(undefined),
            publishSv1BridgeUpdate: jest.fn().mockResolvedValue(true),
        };

        const createSnapshotForTemplate = jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
                id: '10',
                payoutOutputs: [
                    { address: 'bchreg:qraslvsn4dh5mk4cyax0elvpkz2uhgwjqyy4me3pxl', amountSats: 45_000_000 },
                    { address: 'bchreg:qrxnzl9t3he8jstun0y95h98ke3uvl65wgc7f398xn', amountSats: 4_955_000_000 },
                ],
            });
        const isColdStartWindow = jest.fn()
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce(false);

        const cfg = {
            get: jest.fn((key: string) => {
                const map: Record<string, string> = {
                    NETWORK: 'regtest',
                    SV1_SUBSIDY_BRIDGE_ENABLED: 'false',
                    PPLNS_STRATUM_PORTS: '3432',
                };
                return map[key];
            }),
        };

        const service = new BitcoinRpcService(
            cfg as any,
            { saveBlock: jest.fn().mockResolvedValue(undefined), getSavedBlockTemplate: jest.fn() } as any,
            redis as any,
            { createSnapshotForTemplate, isColdStartWindow } as any,
        );
        service.miningInfo = { blocks: 110 } as any;
        jest.spyOn(service as any, 'fetchBlockTemplate').mockResolvedValue(template);

        await service.getAndBroadcastLatestTemplate('startup');
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));

        const coldStartStored = stored.find(t => t.payoutMode === 'pplns' && t.payoutColdStart === true);
        expect(coldStartStored).toBeDefined();
        expect(coldStartStored?.payoutSnapshotId).toBeUndefined();

        // Same template signature on periodic refresh should re-run PPLNS publication and upgrade to snapshot 10
        await service.getAndBroadcastLatestTemplate('periodic');
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));

        const upgraded = stored.find(t => t.payoutMode === 'pplns' && t.payoutSnapshotId === '10');
        expect(upgraded).toBeDefined();
        expect(upgraded?.payoutColdStart).toBeUndefined();
    });

    it('accepts chipnet chain when COIN=BCH and NETWORK=testnet', () => {
        process.env.COIN = 'BCH';
        const cfg = {
            get: jest.fn((key: string) => (key === 'NETWORK' ? 'testnet' : undefined)),
        };
        const service = new BitcoinRpcService(cfg as any, {} as any, {} as any);
        expect(() => (service as any).validateConfiguredNetworkAgainstCore('chip')).not.toThrow();
        expect(() => (service as any).validateConfiguredNetworkAgainstCore('chipnet')).not.toThrow();
        expect(() => (service as any).validateConfiguredNetworkAgainstCore('main')).toThrow();
    });
});
