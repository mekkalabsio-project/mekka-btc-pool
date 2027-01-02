# Pool tag and verses in pool blocks

Pool-built blocks write the pool tag first. If verses are configured, the pool adds one space and the verse selected for that block height.

- `POOL_TAG`: the pool identifier. If unset or blank, the default is `Public-Pool`. Example: `POOL_TAG='/MekkaHash/'`.
- `COINBASE_VERSE`: one verse, including its reference.
- `COINBASE_VERSES`: JSON array. When set, it takes priority over `COINBASE_VERSE`. Verses that do not fit are removed from the rotation. The remaining entries are selected by block height modulo the number of remaining entries, so all pool workers use the same verse for the same height.
- If no verse is configured, or no configured verse fits, the pool writes only the pool tag, without a trailing space.

With none of these variables set, blocks keep the existing `Public-Pool` text.

Recreate the pool after changing these values. Docker Compose passes the variables through from the Compose environment or its `.env` file. The production deployment reads its mounted environment file directly. Wrap values in single quotes in an environment file.

## Size limits

The first transaction of a Bitcoin block has at most 100 bytes for its input script. The pool writes the BIP34 height, then the raw ASCII text, then the extranonces.

- Stratum V1 only: 100 - 4 (height) - 12 (extranonces) = **84 bytes**.
- If `STRATUM_V2_PORTS` or `PPLNS_STRATUM_V2_PORTS` enables a Stratum V2 listener, that listener supports extended channels: 100 - 4 - 14 = **82 bytes** for all pool-built jobs.

The same maximum applies at lower regtest heights. If a future block height needs more than four bytes, the limit decreases accordingly.

Text must be printable ASCII. At startup, the pool logs an error for each verse whose combined text exceeds the active limit and skips that verse. Text is never truncated, and mining continues. An invalid pool tag falls back to `Public-Pool`. A malformed rotation list disables the rotation and uses the pool tag only.

Payout outputs are unchanged. Custom blocks built by external DATUM gateways or Stratum V2 job-declaration clients remain controlled by those clients; the pool's own Stratum V1, rental, and Stratum V2 jobs use the configured text.

## Example

```dotenv
POOL_TAG='/MekkaHash/'
COINBASE_VERSES='["Joel 2:13 return to the LORD your God.","1 John 4:19 We love because He first loved us."]'
```

Result: `/MekkaHash/ Joel 2:13 return to the LORD your God.`

## Tests

```bash
npx jest src/utils/coinbase-verse.utils.spec.ts --runInBand --forceExit
RUN_VERSE_REGTEST=true BITCOIN_BIN_DIR=/path/to/bitcoin/bin npx jest --config ./test/jest-integration.json --runInBand --forceExit test/bitcoin-regtest-verse.integration-spec.ts
```

The integration test starts and stops its own isolated local regtest node.
