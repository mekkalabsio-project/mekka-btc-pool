import { buildPayoutDistribution } from './payout-distribution';

const ADDRESS_A = 'bc1qs29kyaqqc0fkvj897ke9e5xa9utljjey0y5jjn';
const ADDRESS_B = 'bc1q99n3pu025yyu0jlywpmwzalyhm36tg5u37w20d';
const ADDRESS_C = 'bc1q7yx4d3xspf4xvssmsm4prf4mg2slkv8jtkc5l6';

describe('buildPayoutDistribution', () => {
    it('should conserve the full coinbase reward across outputs', () => {
        const result = buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 2, acceptedShareCount: 2 },
                { address: ADDRESS_B, creditedDifficulty: 1, acceptedShareCount: 1 },
            ],
            balances: [],
            coinbaseValueSats: 1000,
            feePercent: 0,
            minOutputSats: 546,
            coinbaseWeightBudget: 50_000,
        });

        expect(result.payoutOutputs.map(entry => ({
            address: entry.address,
            payoutSats: entry.payoutSats,
            balanceAfterSats: entry.balanceAfterSats,
        }))).toEqual([
            { address: ADDRESS_A, payoutSats: 667, balanceAfterSats: 0 },
            { address: ADDRESS_B, payoutSats: 333, balanceAfterSats: 0 },
        ]);
        expect(result.distributedSats).toBe(1000);
        expect(result.unallocatedRemainderSats).toBe(0);
    });

    it('should include small active miner payouts instead of reallocating their work', () => {
        const result = buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 999, acceptedShareCount: 999 },
                { address: ADDRESS_B, creditedDifficulty: 1, acceptedShareCount: 1 },
            ],
            balances: [],
            coinbaseValueSats: 1000,
            feePercent: 0,
            minOutputSats: 546,
            coinbaseWeightBudget: 50_000,
        });

        const pending = result.entries.find(entry => entry.address === ADDRESS_B);
        const paid = result.entries.find(entry => entry.address === ADDRESS_A);

        expect(pending).toEqual(expect.objectContaining({
            includedInCoinbase: true,
            grossPayoutSats: 1,
            payoutSats: 1,
            balanceAfterSats: 0,
        }));
        expect(paid).toEqual(expect.objectContaining({
            includedInCoinbase: true,
            payoutSats: 999,
            balanceAfterSats: 0,
        }));
        expect(result.distributedSats).toBe(1000);
        expect(result.unallocatedRemainderSats).toBe(0);
    });

    it('should trim outputs that do not fit the coinbase weight budget', () => {
        const result = buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 10, acceptedShareCount: 1 },
                { address: ADDRESS_B, creditedDifficulty: 9, acceptedShareCount: 1 },
                { address: ADDRESS_C, creditedDifficulty: 8, acceptedShareCount: 1 },
            ],
            balances: [],
            coinbaseValueSats: 3000,
            feePercent: 0,
            minOutputSats: 546,
            coinbaseWeightBudget: 850,
        });

        expect(result.payoutOutputs).toHaveLength(1);
        expect(result.payoutOutputs[0].address).toBe(ADDRESS_A);
        expect(result.payoutOutputs[0]).toEqual(expect.objectContaining({
            payoutSats: 3000,
            balanceAfterSats: -1889,
        }));
        expect(result.entries.find(entry => entry.address === ADDRESS_B))
            .toEqual(expect.objectContaining({ includedInCoinbase: false, balanceAfterSats: 1000 }));
        expect(result.entries.find(entry => entry.address === ADDRESS_C))
            .toEqual(expect.objectContaining({ includedInCoinbase: false, balanceAfterSats: 889 }));
        expect(result.distributedSats).toBe(3000);
        expect(result.unallocatedRemainderSats).toBe(0);
    });

    it('should apply positive and negative carried balances to the next distribution', () => {
        const result = buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 10, acceptedShareCount: 1 },
                { address: ADDRESS_B, creditedDifficulty: 10, acceptedShareCount: 1 },
            ],
            balances: [
                { address: ADDRESS_A, balanceSats: 100 },
                { address: ADDRESS_B, balanceSats: -100 },
            ],
            coinbaseValueSats: 2000,
            feePercent: 0,
            minOutputSats: 546,
            coinbaseWeightBudget: 50_000,
        });

        expect(result.payoutOutputs.map(entry => ({
            address: entry.address,
            payoutSats: entry.payoutSats,
            balanceAfterSats: entry.balanceAfterSats,
        }))).toEqual([
            { address: ADDRESS_A, payoutSats: 1100, balanceAfterSats: 0 },
            { address: ADDRESS_B, payoutSats: 900, balanceAfterSats: 0 },
        ]);
        expect(result.unallocatedRemainderSats).toBe(0);
    });

    it('should reserve a configured fee output before miner distribution', () => {
        const result = buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 1, acceptedShareCount: 1 },
            ],
            balances: [],
            coinbaseValueSats: 100000,
            feeAddress: ADDRESS_C,
            feePercent: 2,
            minOutputSats: 546,
            coinbaseWeightBudget: 50_000,
        });

        expect(result.payoutOutputs[0]).toEqual(expect.objectContaining({
            address: ADDRESS_C,
            payoutSats: 2000,
        }));
        expect(result.payoutOutputs[1]).toEqual(expect.objectContaining({
            address: ADDRESS_A,
            payoutSats: 98000,
        }));
    });

    it('merges the fee into an excluded miner row for the same address', () => {
        const result = buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 99, acceptedShareCount: 99 },
                { address: ADDRESS_C, creditedDifficulty: 1, acceptedShareCount: 1 },
            ],
            balances: [],
            coinbaseValueSats: 100_000,
            feeAddress: ADDRESS_C,
            feePercent: 2,
            minOutputSats: 546,
            coinbaseWeightBudget: 1_050,
        });

        expect(result.entries.filter(entry => entry.address === ADDRESS_C)).toHaveLength(1);
        expect(result.payoutOutputs.filter(entry => entry.address === ADDRESS_C)).toHaveLength(1);
        expect(result.payoutOutputs.find(entry => entry.address === ADDRESS_C)).toEqual(expect.objectContaining({
            payoutSats: 2_000,
            includedInCoinbase: true,
        }));
        expect(result.distributedSats).toBe(100_000);
    });

    const BLOCK = 312_500_000;

    function splitResult(overrides: Partial<Parameters<typeof buildPayoutDistribution>[0]> = {}) {
        return buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 1, acceptedShareCount: 1 },
            ],
            balances: [],
            coinbaseValueSats: BLOCK,
            feeAddress: ADDRESS_C,
            feePercent: 0.90,
            founderFeeAddress: ADDRESS_B,
            founderFeePercent: 0.20,
            minOutputSats: 546,
            coinbaseWeightBudget: 50_000,
            ...overrides,
        });
    }

    function outputSats(result: ReturnType<typeof buildPayoutDistribution>, address: string): number {
        return result.payoutOutputs.find(entry => entry.address === address)?.payoutSats ?? 0;
    }

    it('splits 0.90% total / 0.20% founder on a 3.125 BTC block with zero drift', () => {
        const result = splitResult();
        expect(result.feeSats).toBe(2_812_500);
        expect(outputSats(result, ADDRESS_C)).toBe(2_187_500);
        expect(outputSats(result, ADDRESS_B)).toBe(625_000);
        expect(outputSats(result, ADDRESS_A)).toBe(309_687_500);
        expect(outputSats(result, ADDRESS_C) + outputSats(result, ADDRESS_B)).toBe(result.feeSats);
        expect(result.feeSats + outputSats(result, ADDRESS_A)).toBe(BLOCK);
        expect(result.distributedSats).toBe(BLOCK);
        expect(result.unallocatedRemainderSats).toBe(0);
    });

    it('splits 0.50% and 0.75% totals with a 0.20% founder cut', () => {
        const half = splitResult({ feePercent: 0.50 });
        expect(half.feeSats).toBe(1_562_500);
        expect(outputSats(half, ADDRESS_B)).toBe(625_000);
        expect(outputSats(half, ADDRESS_C)).toBe(937_500);
        expect(outputSats(half, ADDRESS_A)).toBe(310_937_500);

        const threeQuarter = splitResult({ feePercent: 0.75 });
        expect(threeQuarter.feeSats).toBe(2_343_750);
        expect(outputSats(threeQuarter, ADDRESS_B)).toBe(625_000);
        expect(outputSats(threeQuarter, ADDRESS_C)).toBe(1_718_750);
        expect(outputSats(threeQuarter, ADDRESS_A)).toBe(310_156_250);
    });

    it('keeps zero rounding drift on an odd-sat block of 312,500,001', () => {
        const odd = 312_500_001;
        const result = splitResult({ coinbaseValueSats: odd });
        const company = outputSats(result, ADDRESS_C);
        const founder = outputSats(result, ADDRESS_B);
        const miner = outputSats(result, ADDRESS_A);
        expect(result.feeSats).toBe(2_812_500);
        expect(company).toBe(2_187_500);
        expect(founder).toBe(625_000);
        expect(company + founder).toBe(result.feeSats);
        expect(result.feeSats + miner).toBe(odd);
        expect(result.distributedSats).toBe(odd);
        expect(result.unallocatedRemainderSats).toBe(0);
    });

    it('clamps founderFeePercent above feePercent so the founder never exceeds the total fee', () => {
        const result = splitResult({ feePercent: 0.20, founderFeePercent: 0.50 });
        expect(result.feeSats).toBe(625_000);
        expect(outputSats(result, ADDRESS_B)).toBe(625_000);
        expect(outputSats(result, ADDRESS_C)).toBe(0);
        expect(result.payoutOutputs.filter(entry => entry.address === ADDRESS_C)).toHaveLength(0);
        expect(outputSats(result, ADDRESS_A)).toBe(BLOCK - 625_000);
        expect(result.distributedSats).toBe(BLOCK);
    });

    it('rolls a sub-dust founder share into the company fee output', () => {
        const coinbase = 200_000;
        const result = splitResult({ coinbaseValueSats: coinbase });
        expect(result.feeSats).toBe(1_800);
        expect(outputSats(result, ADDRESS_B)).toBe(0);
        expect(outputSats(result, ADDRESS_C)).toBe(1_800);
        expect(result.payoutOutputs.filter(entry => entry.address === ADDRESS_B)).toHaveLength(0);
        expect(outputSats(result, ADDRESS_A)).toBe(coinbase - 1_800);
    });

    it('rolls a sub-dust company remainder into the founder fee output', () => {
        const result = splitResult({ founderFeePercent: 0.8999 });
        expect(result.feeSats).toBe(2_812_500);
        expect(outputSats(result, ADDRESS_C)).toBe(0);
        expect(outputSats(result, ADDRESS_B)).toBe(2_812_500);
        expect(result.payoutOutputs.filter(entry => entry.address === ADDRESS_C)).toHaveLength(0);
        expect(outputSats(result, ADDRESS_A)).toBe(BLOCK - 2_812_500);
    });

    it('merges founder and company fees when both addresses are the same', () => {
        const result = splitResult({ founderFeeAddress: ADDRESS_C });
        expect(result.feeSats).toBe(2_812_500);
        expect(result.payoutOutputs.filter(entry => entry.address === ADDRESS_C)).toHaveLength(1);
        expect(outputSats(result, ADDRESS_C)).toBe(2_812_500);
        expect(result.entries.filter(entry => entry.address === ADDRESS_C)).toHaveLength(1);
    });

    it('merges the founder fee into an active miner with the same address', () => {
        const result = buildPayoutDistribution({
            addressWork: [
                { address: ADDRESS_A, creditedDifficulty: 1, acceptedShareCount: 1 },
                { address: ADDRESS_B, creditedDifficulty: 1, acceptedShareCount: 1 },
            ],
            balances: [],
            coinbaseValueSats: BLOCK,
            feeAddress: ADDRESS_C,
            feePercent: 0.90,
            founderFeeAddress: ADDRESS_B,
            founderFeePercent: 0.20,
            minOutputSats: 546,
            coinbaseWeightBudget: 50_000,
        });
        expect(result.entries.filter(entry => entry.address === ADDRESS_B)).toHaveLength(1);
        expect(result.payoutOutputs.filter(entry => entry.address === ADDRESS_B)).toHaveLength(1);
        const founderMiner = result.payoutOutputs.find(entry => entry.address === ADDRESS_B);
        expect(founderMiner?.includedInCoinbase).toBe(true);
        expect(founderMiner!.payoutSats).toBeGreaterThan(625_000);
        expect(outputSats(result, ADDRESS_C)).toBe(2_187_500);
        expect(result.distributedSats).toBe(BLOCK);
        const addresses = result.payoutOutputs.map(entry => entry.address);
        expect(new Set(addresses).size).toBe(addresses.length);
    });

    it('reserves 248 WU for two P2WPKH fee outputs', () => {
        const companyFee = 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';
        const founderFee = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
        const minerC = 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3';
        const miners = [
            { address: ADDRESS_A, creditedDifficulty: 3, acceptedShareCount: 1 },
            { address: ADDRESS_B, creditedDifficulty: 2, acceptedShareCount: 1 },
            { address: minerC, creditedDifficulty: 1, acceptedShareCount: 1 },
        ];
        const budget = 1_088;
        const oneFee = buildPayoutDistribution({
            addressWork: miners,
            balances: [],
            coinbaseValueSats: BLOCK,
            feeAddress: companyFee,
            feePercent: 0.90,
            minOutputSats: 546,
            coinbaseWeightBudget: budget,
        });
        const twoFees = buildPayoutDistribution({
            addressWork: miners,
            balances: [],
            coinbaseValueSats: BLOCK,
            feeAddress: companyFee,
            feePercent: 0.90,
            founderFeeAddress: founderFee,
            founderFeePercent: 0.20,
            minOutputSats: 546,
            coinbaseWeightBudget: budget,
        });
        const oneFeeMiners = oneFee.payoutOutputs.filter(entry => entry.address !== companyFee);
        const twoFeeMiners = twoFees.payoutOutputs.filter(entry => entry.address !== companyFee && entry.address !== founderFee);
        expect(oneFeeMiners).toHaveLength(2);
        expect(twoFeeMiners).toHaveLength(1);
        expect(twoFees.payoutOutputs.filter(entry => entry.address === companyFee || entry.address === founderFee)).toHaveLength(2);
    });

    it('keeps a single fee output when the founder address is blank', () => {
        const result = splitResult({ founderFeeAddress: '', founderFeePercent: 0.20 });
        expect(result.feeSats).toBe(2_812_500);
        expect(outputSats(result, ADDRESS_C)).toBe(2_812_500);
        expect(result.payoutOutputs.filter(entry => entry.address === ADDRESS_B)).toHaveLength(0);
    });
});
