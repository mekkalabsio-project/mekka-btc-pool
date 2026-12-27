# MEKKALABS notice

This repository is a modified fork of [benjamin-wilson/public-pool](https://github.com/benjamin-wilson/public-pool), branch `timescaledb`, at commit `bdf32b37f090c13fe993f5db090f675a6436a114`.

It is distributed under the GNU Affero General Public License v3.0. The upstream license text is preserved verbatim in `LICENSE.txt`.

## Modifications

MEKKALABS changed the payout snapshot so one configured total pool fee can be paid as two coinbase outputs: the pool fee address, plus an optional founder/dev slice of that same total. The founder/dev slice is never added on top of the total fee. When the optional founder settings are blank or zero, behavior stays a single fee output.

The optional SOLO_FEE_ENABLED setting applies that same fee split to Solo mining jobs over Stratum V1 and V2. It is disabled by default.

Configuration values and payout addresses are supplied only through the server environment. They are not stored in this repository.

The optional PAYOUT_FINDER_BONUS_PERCENT setting adds a per-miner PPLNS block finder bonus to Stratum V1 and V2 jobs. It is disabled by default and does not change Solo mining.
