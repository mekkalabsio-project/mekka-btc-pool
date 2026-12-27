# Rental hashpower support

Dedicated Stratum V1 listeners for Braiins Hashpower, NiceHash SHA256AsicBoost,
and MiningRigRentals. Both listeners are disabled unless configured.

| Listener | Recommended port | Payout |
| --- | --- | --- |
| Standard Solo | 3333 | Existing Solo payout |
| Standard PPLNS | 3332 | Existing PPLNS payout |
| Rental Solo | 3343 | Same Solo path: 0.90% all-in (0.70% Treasury + 0.20% Founder), 99.10% finder |
| Rental PPLNS | 3342 | Same PPLNS path: 0.90% all-in + 5% Finder Bonus (94.10% window + 5.00% finder + 0.70% Treasury + 0.20% Founder) |

The percentages above are those produced by the existing fee configuration:
`PAYOUT_FEE_PERCENT=0.90`, `PAYOUT_FOUNDER_FEE_PERCENT=0.20`,
`SOLO_FEE_ENABLED=true`, and `PAYOUT_FINDER_BONUS_PERCENT=5`.
Rental listeners reuse these payout paths and do not change fees.

Port 3334 is reserved for the internal HTTP API and cannot be used as a rental
port. Startup also rejects rental ports that overlap other configured listeners.

## Enable

```dotenv
RENTAL_SOLO_STRATUM_PORT=3343
RENTAL_PPLNS_STRATUM_PORT=3342
```

Each port can be enabled independently. Leave a variable unset or empty to
disable that listener. Difficulty settings are documented in `.env.example`.

Publishing container ports is separate. The optional
`docker-compose.rental.yml` overlay publishes both recommended ports.
Firewall rules are not changed by this application.

Rental listeners accept Stratum V1 only, which is the protocol used by these
rental marketplaces. Standard listeners retain their existing protocol detection.

## Difficulty and load protection

- Starting difficulty and floor: 1,048,576.
- Ceiling: 68,719,476,736 (2^36).
- Target: one share every 30 seconds per connection.
- After four accepted shares, an excessive share rate immediately raises
  difficulty toward the target. Difficulty decreases by at most half after
  five minutes of slower mining.
- Shares sent during the ten seconds after an increase are accepted at the
  previous difficulty and credited at that lower difficulty.
- Rental difficulty updates send a new job with `clean_jobs=false`.
- Each rental connection is limited to 40 messages/second with a burst of 200.
  All rental connections in one worker share a limit of 200 messages/second
  with a burst of 1,000. Connections exceeding a limit are disconnected.

At 1,048,576, 10 PH/s produces about 2.22 shares/second and 100 PH/s produces
about 22.20 shares/second before the first adjustment.

## Extranonce and version rolling

All Stratum V1 listeners retain the existing 4-byte extranonce1 and 8-byte
extranonce2. Braiins Hashpower requires at least 7 bytes and recommends 8.
The coinbase scriptSig is the BIP-34 height, an 11-byte pool tag, and 12 bytes
of extranonces: 27 bytes at current heights. Mining jobs reject a scriptSig
outside Bitcoin's 2..100 byte consensus range.

`mining.configure` continues to enable BIP-320 version rolling with mask
`1fffe000`.

Clients can advertise support for extranonce updates in three ways:

- `mining.extranonce.subscribe`, which returns `true`;
- the BIP-310 `subscribe-extranonce` extension in `mining.configure`;
- a `#xnsub` suffix on the authorization username or password.

The pool keeps extranonce1 stable throughout a normal session, as Braiins
Hashpower requires. An explicit update is sent only to subscribed clients,
followed by a new job. Shares using the previous extranonce remain verifiable
for ten seconds.

## Hardware compatibility of 8-byte extranonce2

- Bitaxe / ESP-Miner: reads the length from the pool and supports up to 32 bytes.
  Older releases had a counter-generation issue above 4 bytes, described by the
  reporter as not affecting mining; it was fixed in
  [ESP-Miner #1168](https://github.com/bitaxeorg/ESP-Miner/pull/1168).
- NerdQAxe++: accepts 1..16 bytes and documents that pools use 4..8 bytes.
  See [NerdQAxe firmware](https://github.com/shufps/ESP-Miner-NerdQAxePlus/blob/develop/main/stratum/stratum_api.h).
- Antminer: Bitmain's published cgminer accepts 2..16 bytes.
  See [bitmaintech/cgminer](https://github.com/bitmaintech/cgminer/blob/master/util.c).
- Avalon: Canaan's published cgminer accepts 2..16 bytes.
  See [Avalon_Nano3s](https://github.com/Canaan-Creative/Avalon_Nano3s/blob/04c84d312a4e38c1efa437b086bbcb297749e77a/cg_miner/cgminer/util.c).
- Whatsminer: stock firmware is closed source and was not independently verified.

The pool already used 8 bytes on both standard ports before rental support was
added, so retaining that value avoids changing existing miners.
