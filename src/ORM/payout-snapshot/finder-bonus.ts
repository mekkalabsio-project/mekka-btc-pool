import type { AddressObject } from '../../models/MiningJob';
import { calculateFeeSplit, satsForPercent } from './payout-distribution';
import { canonicalCashAddr, isBch } from '../../utils/bch-address.utils';

export function canonicalPayoutAddress(address: string): string {
    if (isBch()) {
        try {
            return canonicalCashAddr(address, process.env.NETWORK);
        } catch {
            return address;
        }
    }
    // Bech32 addresses may be entirely uppercase. Base58 addresses are case-sensitive.
    if (/^(bc1|tb1|bcrt1)/i.test(address)
        && (address === address.toLowerCase() || address === address.toUpperCase())) {
        return address.toLowerCase();
    }
    return address;
}

/** Optional PPLNS-only bonus. Unset, blank, or 0 preserves the original payout. */
export function getFinderBonusPercent(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.PAYOUT_FINDER_BONUS_PERCENT?.trim();
    if (!raw) {
        return 0;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
        throw new Error('Invalid PAYOUT_FINDER_BONUS_PERCENT');
    }
    return value;
}

interface Weighted {
    key: string;
    weight: number;
}

/** Largest-remainder allocation using integer arithmetic. */
function allocate(targets: Weighted[], amount: number): Map<string, number> {
    const result = new Map<string, number>();
    const positive = targets.filter(target => target.weight > 0);
    const total = positive.reduce((sum, target) => sum + BigInt(target.weight), 0n);
    if (amount <= 0 || total <= 0n) {
        return result;
    }
    let assigned = 0n;
    const rows = positive.map(target => {
        const product = BigInt(target.weight) * BigInt(amount);
        const whole = product / total;
        assigned += whole;
        result.set(target.key, Number(whole));
        return { ...target, fraction: product % total };
    });
    rows.sort((a, b) => {
        if (a.fraction !== b.fraction) {
            return a.fraction > b.fraction ? -1 : 1;
        }
        return b.weight - a.weight || a.key.localeCompare(b.key);
    });
    let residual = Number(BigInt(amount) - assigned);
    for (const row of rows) {
        if (residual <= 0) {
            break;
        }
        result.set(row.key, (result.get(row.key) ?? 0) + 1);
        residual--;
    }
    return result;
}

interface Row {
    key: string;
    address: string;
    fee: number;
    miner: number;
}

/**
 * Build the payout for the miner hashing this particular PPLNS job.
 * The shared snapshot is never mutated. Pool fees are preserved exactly, and
 * the snapshot's miner allocations determine each participant's proportional share.
 */
/** Base PPLNS allocations before any finder bonus, for expected-payout reporting. */
export function buildPplnsBasePayoutInformation(
    snapshotOutputs: AddressObject[],
    coinbaseValueSats: number,
    env: NodeJS.ProcessEnv = process.env,
): AddressObject[] {
    return buildPayout(snapshotOutputs, '', coinbaseValueSats, env, true);
}

/**
 * Non-custodial PPLNS cold-start payout when no finalized share rollup batch exists yet.
 * Applies the configured pool fee (and optional founder split) and pays the remainder
 * directly to the block finder so first PPLNS miners can receive work and populate the window.
 */
export function buildPplnsColdStartPayoutInformation(
    finderAddress: string,
    coinbaseValueSats: number,
    env: NodeJS.ProcessEnv = process.env,
): AddressObject[] {
    const trimmedFinder = finderAddress?.trim() ?? '';
    if (!trimmedFinder) {
        throw new Error('PPLNS cold-start payout requires the mining client address');
    }
    if (!Number.isSafeInteger(coinbaseValueSats) || coinbaseValueSats <= 0) {
        throw new Error('Invalid block reward for PPLNS cold-start payout');
    }

    const feePercent = Number(env.PAYOUT_FEE_PERCENT ?? 0);
    const founderFeePercent = Number(env.PAYOUT_FOUNDER_FEE_PERCENT ?? 0);
    const rawMin = Number(env.PAYOUT_MIN_OUTPUT_SATS);
    const minOutputSats = Math.max(546, Number.isInteger(rawMin) && rawMin >= 0 ? rawMin : 546);
    const split = calculateFeeSplit(coinbaseValueSats, {
        feeAddress: env.PAYOUT_FEE_ADDRESS,
        feePercent: Number.isFinite(feePercent) && feePercent > 0 ? feePercent : 0,
        founderFeeAddress: env.PAYOUT_FOUNDER_FEE_ADDRESS,
        founderFeePercent: Number.isFinite(founderFeePercent) && founderFeePercent > 0 ? founderFeePercent : 0,
    }, minOutputSats);

    if (split.feeSats === 0) {
        return [{ address: trimmedFinder, amountSats: coinbaseValueSats }];
    }

    const outputs: { address: string; amountSats: number }[] = [];
    const add = (address: string, amountSats: number) => {
        if (!address || amountSats <= 0) {
            return;
        }
        const key = canonicalPayoutAddress(address);
        const existing = outputs.find(output => canonicalPayoutAddress(output.address) === key);
        if (existing) {
            existing.amountSats += amountSats;
        } else {
            outputs.push({ address, amountSats });
        }
    };
    add(trimmedFinder, split.minerRewardSats);
    add(split.feeAddress, split.companyFeeSats);
    add(split.founderFeeAddress, split.founderFeeSats);

    const total = outputs.reduce((sum, output) => sum + output.amountSats, 0);
    if (total !== coinbaseValueSats || outputs.some(output => !Number.isSafeInteger(output.amountSats))) {
        throw new Error('PPLNS cold-start split does not equal the block reward');
    }
    return outputs;
}

export function buildPplnsPayoutInformation(
    snapshotOutputs: AddressObject[],
    finderAddress: string,
    coinbaseValueSats: number,
    env: NodeJS.ProcessEnv = process.env,
): AddressObject[] {
    return buildPayout(snapshotOutputs, finderAddress, coinbaseValueSats, env, false);
}

function buildPayout(
    snapshotOutputs: AddressObject[],
    finderAddress: string,
    coinbaseValueSats: number,
    env: NodeJS.ProcessEnv,
    baseOnly: boolean,
): AddressObject[] {
    const bonusPercent = getFinderBonusPercent(env);
    if (bonusPercent === 0 || !snapshotOutputs || snapshotOutputs.length === 0) {
        return snapshotOutputs;
    }
    if (!baseOnly && (!finderAddress || !finderAddress.trim())) {
        throw new Error('PPLNS finder bonus requires the mining client address');
    }
    if (!Number.isSafeInteger(coinbaseValueSats) || coinbaseValueSats <= 0) {
        throw new Error('Invalid block reward for PPLNS finder bonus');
    }

    const feePercent = Number(env.PAYOUT_FEE_PERCENT ?? 0);
    const founderFeePercent = Number(env.PAYOUT_FOUNDER_FEE_PERCENT ?? 0);
    if ((Number.isFinite(feePercent) ? Math.max(0, feePercent) : 0) + bonusPercent > 100) {
        throw new Error('PAYOUT_FEE_PERCENT and PAYOUT_FINDER_BONUS_PERCENT exceed 100%');
    }
    const rawMin = Number(env.PAYOUT_MIN_OUTPUT_SATS);
    const minOutputSats = Math.max(546, Number.isInteger(rawMin) && rawMin >= 0 ? rawMin : 546);
    const split = calculateFeeSplit(coinbaseValueSats, {
        feeAddress: env.PAYOUT_FEE_ADDRESS,
        feePercent,
        founderFeeAddress: env.PAYOUT_FOUNDER_FEE_ADDRESS,
        founderFeePercent,
    }, minOutputSats);

    const finderBonusSats = satsForPercent(coinbaseValueSats, bonusPercent);
    if (finderBonusSats === 0) {
        return snapshotOutputs;
    }
    const pplnsPoolSats = coinbaseValueSats - split.feeSats - finderBonusSats;
    if (pplnsPoolSats < 0) {
        throw new Error('PPLNS finder bonus and fees exceed the block reward');
    }

    const fees = new Map<string, number>();
    const addFee = (address: string, amount: number) => {
        if (amount > 0) {
            const key = canonicalPayoutAddress(address);
            fees.set(key, (fees.get(key) ?? 0) + amount);
        }
    };
    addFee(split.feeAddress, split.companyFeeSats);
    addFee(split.founderFeeAddress, split.founderFeeSats);

    const rows = new Map<string, Row>();
    let snapshotTotal = 0;
    for (const output of snapshotOutputs) {
        const amount = output.amountSats;
        if (!output.address || !Number.isSafeInteger(amount) || (amount as number) < 0) {
            throw new Error('PPLNS snapshot contains an invalid payout output');
        }
        snapshotTotal += amount as number;
        const key = canonicalPayoutAddress(output.address);
        const row = rows.get(key) ?? { key, address: output.address, fee: 0, miner: 0 };
        row.miner += amount as number;
        rows.set(key, row);
    }
    if (snapshotTotal !== coinbaseValueSats) {
        throw new Error('PPLNS snapshot does not equal the block reward');
    }
    for (const [key, fee] of fees) {
        const row = rows.get(key);
        if (!row || row.miner < fee) {
            throw new Error('PPLNS snapshot does not contain the configured pool fee');
        }
        row.fee = fee;
        row.miner -= fee;
    }

    const allocations = allocate(
        [...rows.values()].map(row => ({ key: row.key, weight: row.miner })),
        pplnsPoolSats,
    );
    if (pplnsPoolSats > 0 && allocations.size === 0) {
        throw new Error('PPLNS snapshot has no miner payouts');
    }

    const outputs = new Map<string, { key: string; address: string; fee: number; miner: number }>();
    for (const row of rows.values()) {
        outputs.set(row.key, {
            key: row.key,
            address: row.address,
            fee: row.fee,
            miner: allocations.get(row.key) ?? 0,
        });
    }
    const finderKey = baseOnly ? null : canonicalPayoutAddress(finderAddress.trim());
    if (finderKey !== null) {
        const finder = outputs.get(finderKey);
        if (finder) {
            finder.miner += finderBonusSats;
        } else {
            outputs.set(finderKey, {
                key: finderKey,
                address: finderAddress.trim(),
                fee: 0,
                miner: finderBonusSats,
            });
        }
    }

    // Move dust to the remaining miner outputs without changing pool fees.
    // If every remaining miner output would be dust, retain the outputs so no sats are lost.
    const redistribute = (removed: Row): void => {
        outputs.delete(removed.key);
        // Prefer existing PPLNS participants so a new finder's bonus stays exact.
        const participants = [...outputs.values()].filter(row =>
            row.miner > 0 && (rows.get(row.key)?.miner ?? 0) > 0);
        const recipients = participants.filter(row => row.fee + row.miner >= minOutputSats);
        const targets = recipients.length > 0
            ? recipients
            : [...outputs.values()].filter(row => row.miner > 0 && row.fee + row.miner >= minOutputSats);
        if (targets.length === 0) {
            outputs.set(removed.key, removed);
            return;
        }
        const extra = allocate(
            targets.map(row => ({ key: row.key, weight: row.miner })),
            removed.fee + removed.miner,
        );
        for (const target of targets) {
            target.miner += extra.get(target.key) ?? 0;
        }
    };

    for (const row of [...outputs.values()]) {
        const amount = row.fee + row.miner;
        if (amount === 0) {
            outputs.delete(row.key);
        } else if (amount < minOutputSats && row.key !== finderKey) {
            redistribute(row);
        }
    }

    // A finder outside the window adds one output. Respect the configured output cap.
    const rawMax = Number(env.PAYOUT_MAX_COINBASE_OUTPUTS);
    const maxOutputs = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : 200;
    while (outputs.size > Math.max(snapshotOutputs.length, maxOutputs)) {
        const candidates = [...outputs.values()]
            .filter(row => row.key !== finderKey && row.fee === 0)
            .sort((a, b) => a.miner - b.miner || a.key.localeCompare(b.key));
        if (candidates.length === 0) {
            break;
        }
        const before = outputs.size;
        redistribute(candidates[0]);
        if (outputs.size === before) {
            break;
        }
    }

    const result: AddressObject[] = [...outputs.values()].map(row => ({
        address: row.address,
        amountSats: row.fee + row.miner,
    }));
    const total = result.reduce((sum, output) => sum + (output.amountSats ?? 0), 0);
    if (total !== coinbaseValueSats - (baseOnly ? finderBonusSats : 0)
        || result.some(output => !Number.isSafeInteger(output.amountSats) || (output.amountSats ?? 0) <= 0)) {
        throw new Error('PPLNS finder bonus split does not equal the block reward');
    }
    return result;
}
