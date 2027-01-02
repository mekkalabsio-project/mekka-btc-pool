import { Expose, Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsNumber, IsOptional, IsPositive, IsString, Max, MaxLength } from 'class-validator';

import { eRequestMethod } from '../enums/eRequestMethod';
import { IsBitcoinAddress } from '../validators/bitcoin-address.validator';
import { StratumBaseMessage } from './StratumBaseMessage';
import { canonicalCashAddr, isBch } from '../../utils/bch-address.utils';
import { MAX_STRATUM_DIFFICULTY } from './SuggestDifficultyMessage';

// Some miners append #xnsub to the username or password to advertise
// support for mining.set_extranonce. It is a protocol flag, not part of the payout identity.
function stripExtranonceFlag(value: string): string {
    return value.replace(/#xnsub(?=$|[#,&])/gi, '');
}

export class AuthorizationMessage extends StratumBaseMessage {
    public get extranonceSubscription(): boolean {
        return [this.params?.[0], this.params?.[1]].some(value =>
            typeof value === 'string' && /#xnsub(?=$|[#,&])/i.test(value));
    }

    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(2)
    params: string[];

    @Expose()
    @IsString()
    @Transform(({ value, key, obj, type }) => {
        const address = stripExtranonceFlag(obj.params[0]).split('.')[0];
        if (isBch()) {
            try {
                return canonicalCashAddr(address, process.env.NETWORK);
            } catch {
                return address;
            }
        }
        return address;
    })
    @IsBitcoinAddress()
    public address: string;

    @Expose()
    @IsString()
    @MaxLength(64)
    @Transform(({ value, key, obj, type }) => {
        const workerName = stripExtranonceFlag(obj.params[0]).split('.')[1];
        if (workerName == null) {
            return 'worker';
        }
        return workerName;
    })
    public worker: string;


    @Expose()
    @IsNumber()
    @IsPositive()
    @Max(MAX_STRATUM_DIFFICULTY)
    @Transform(({ value, key, obj, type }) => {
        const password: string | null = obj.params[1];
        if (password?.includes('d=')) {
            return parseInt(password.split('d=')[1]);
        }
        return null;
    })
    @IsOptional()
    public startingDiff: number;


    @Expose()
    @IsString()
    @Transform(({ value, key, obj, type }) => {
        return obj.params[1];
    })
    @MaxLength(64)
    @IsOptional()
    public password?: string;

    constructor() {
        super();
        this.method = eRequestMethod.AUTHORIZE;

    }


    public response() {
        return {
            id: this.id,
            error: null,
            result: true
        };
    }
}
