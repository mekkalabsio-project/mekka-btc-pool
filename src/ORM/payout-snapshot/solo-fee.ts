import { canonicalCashAddr, isBch } from '../../utils/bch-address.utils';
import type { AddressObject } from '../../models/MiningJob';
import { calculateFeeSplit } from './payout-distribution';

function nonNegativeNumber(value: string | undefined, defaultValue: number): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultValue;
}

function sameAddress(a: string, b: string): boolean {
    if (a === b) {
        return true;
    }
    if (isBch()) {
        try {
            return canonicalCashAddr(a, process.env.NETWORK) === canonicalCashAddr(b, process.env.NETWORK);
        } catch {
            return false;
        }
    }
    // Bech32 addresses may be encoded entirely in uppercase. Base58 is case-sensitive.
    const segwit = /^(bc1|tb1|bcrt1)/i;
    return segwit.test(a) && segwit.test(b)
        && (a === a.toLowerCase() || a === a.toUpperCase())
        && (b === b.toLowerCase() || b === b.toUpperCase())
        && a.toLowerCase() === b.toLowerCase();
}

/** Solo remains a single 100% miner payout unless SOLO_FEE_ENABLED is explicitly enabled. */
export function buildSoloPayoutInformation(
    minerAddress: string,
    coinbaseValueSats: number,
    env: NodeJS.ProcessEnv = process.env,
): AddressObject[] {
    const enabled = env.SOLO_FEE_ENABLED?.trim().toLowerCase();
    if (enabled !== 'true' && enabled !== '1' && enabled !== 'yes') {
        return [{ address: minerAddress, percent: 100 }];
    }

    const feePercent = nonNegativeNumber(env.PAYOUT_FEE_PERCENT, 0);
    const feeAddress = env.PAYOUT_FEE_ADDRESS?.trim() ?? '';
    const founderFeeAddress = env.PAYOUT_FOUNDER_FEE_ADDRESS?.trim() ?? '';
    const founderFeePercent = nonNegativeNumber(env.PAYOUT_FOUNDER_FEE_PERCENT, 0);
    const rawMin = Number(env.PAYOUT_MIN_OUTPUT_SATS);
    const minOutputSats = Math.max(546, Number.isInteger(rawMin) && rawMin >= 0 ? rawMin : 546);

    // Fail closed rather than silently serving a different payout than the configured fee.
    const configuredFee = env.PAYOUT_FEE_PERCENT?.trim();
    if (configuredFee && (!Number.isFinite(Number(configuredFee)) || Number(configuredFee) < 0 || Number(configuredFee) > 100)) {
        throw new Error('Invalid PAYOUT_FEE_PERCENT for Solo fee');
    }
    if (feePercent > 0 && !feeAddress) {
        throw new Error('SOLO_FEE_ENABLED requires PAYOUT_FEE_ADDRESS');
    }
    if (feePercent > 0 && founderFeePercent > 0 && !founderFeeAddress) {
        throw new Error('SOLO_FEE_ENABLED with a founder fee requires PAYOUT_FOUNDER_FEE_ADDRESS');
    }

    const reward = Math.max(0, Math.floor(coinbaseValueSats));
    const split = calculateFeeSplit(reward, {
        feeAddress,
        feePercent,
        founderFeeAddress,
        founderFeePercent,
    }, minOutputSats);
    if (split.feeSats === 0) {
        return [{ address: minerAddress, percent: 100 }];
    }

    const outputs: { address: string; amountSats: number }[] = [];
    const add = (address: string, amountSats: number) => {
        if (amountSats <= 0) {
            return;
        }
        const existing = outputs.find(output => sameAddress(output.address, address));
        if (existing) {
            existing.amountSats += amountSats;
        } else {
            outputs.push({ address, amountSats });
        }
    };
    // Miner first: any remaining satoshis assigned by MiningJob go to the miner.
    add(minerAddress, split.minerRewardSats);
    add(split.feeAddress, split.companyFeeSats);
    add(split.founderFeeAddress, split.founderFeeSats);

    const total = outputs.reduce((sum, output) => sum + output.amountSats, 0);
    if (total !== reward || outputs.some(output => !Number.isSafeInteger(output.amountSats))) {
        throw new Error('Solo fee split does not equal the block reward');
    }
    return outputs;
}
