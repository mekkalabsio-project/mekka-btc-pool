# Optional verse in pool blocks

The pool can write a configurable verse into the blocks it builds. This feature is disabled by default.

- `COINBASE_VERSE`: one verse, including its reference.
- `COINBASE_VERSES`: optional JSON array. When set, it takes priority over `COINBASE_VERSE`. The selected entry is `block height % number of entries`, so all pool workers use the same verse for the same height.
- If both are unset or blank, the pool keeps its existing `Public-Pool` tag.

Restart or recreate the pool after changing either value. Docker Compose passes both variables through from the Compose environment or its `.env` file. Wrap values in single quotes in an environment file.

The first transaction of a Bitcoin block has at most 100 bytes for its input script. The pool writes the BIP34 height, then the raw ASCII text, then the extranonces, matching the existing tag encoding. Stratum V1 uses 12 extranonce bytes (4 + 8); Stratum V2 extended channels use 14 (4 + 10). Verse text is checked against the larger 14-byte reservation so every pool-built protocol stays within the limit.

At current Bitcoin heights, the encoded height is 4 bytes:
- Stratum V1: 100 - 4 - 12 = 84 bytes available.
- Stratum V2 extended, and the enforced verse budget: 100 - 4 - 14 = 82 bytes available.

Text must be printable ASCII. If a value is too long or invalid, the affected job uses the existing pool tag and the pool logs a warning. Text is never truncated, and mining continues. A malformed rotation list disables the whole rotation and uses the existing tag.

Payout outputs are unchanged. Custom blocks built by external DATUM gateways or Stratum V2 job-declaration clients remain controlled by those clients; the pool's own Stratum V1, rental, and Stratum V2 jobs use the configured verse.

For the first announcement of a verse, read it from the accepted block itself.

## Example rotation (KJV)

```dotenv
COINBASE_VERSES='["Romans 12:21 Be not overcome of evil, but overcome evil with good.","Philippians 4:13 I can do all things through Christ which strengtheneth me.","Colossians 3:23 And whatsoever ye do, do it heartily, as to the Lord","Matthew 6:33 But seek ye first the kingdom of God, and his righteousness","Psalm 46:10 Be still, and know that I am God","Psalm 118:23 This is the LORD's doing; it is marvellous in our eyes.","Psalm 127:1 Except the LORD build the house, they labour in vain","James 1:17 Every good gift and every perfect gift is from above","1 Corinthians 10:31 do all to the glory of God","Proverbs 16:3 Commit thy works unto the LORD"]'
```

## Tests

```bash
npx jest src/utils/coinbase-verse.utils.spec.ts --runInBand --forceExit
RUN_VERSE_REGTEST=true BITCOIN_BIN_DIR=/path/to/bitcoin/bin npx jest --config ./test/jest-integration.json --runInBand --forceExit test/bitcoin-regtest-verse.integration-spec.ts
```

The integration test starts and stops its own isolated local regtest node.
