# Pool-wide mode leaderboard

`GET /api/info/leaderboard?limit=25`

Read-only endpoint served by the existing internal API. Keep that API bound to the host loopback interface (the default `API_BIND_HOST`) and access it locally or through the existing private tunnel.

- `limit`: maximum entries **per mode**. Default 25; numeric values are clamped to 1–100. Invalid values use the default.
- `solo` and `pplns`: separate arrays covering every miner address, grouped by address, worker name, and payout mode. Standard and high-difficulty rental listeners are included according to their payout mode.
- Ranking: highest `bestDifficulty` first, then highest `hashrateHs`.
- Includes non-deleted sessions from the last 24 hours and workers with accepted shares during that period. Workers whose sessions disconnected remain offline entries while they have recent accepted shares. The internal `fee` worker is omitted.
- `online`: at least one non-deleted session was updated within `CLIENT_REPORT_ACTIVE_WINDOW_MS` (default 30 minutes), or such a session exists and the worker submitted an accepted share in that window.
- `hashrateHs`: sum of live session hashrates, falling back to accepted work from the last 10 minutes. Offline workers report 0.
- `bestDifficulty` and `acceptedShares24h`: based on the last 24 hours of accepted shares; best difficulty also includes retained non-deleted sessions.
- `windowSharePercent` (PPLNS only): the worker's portion of its address's expected base payout in the latest finalized PPLNS snapshot, expressed as a percentage of the block reward. The address payout is split among workers by their credited work in that snapshot window. It is an estimate, not a pending payout.
- Addresses are masked on the server. Worker names containing wallet addresses are replaced with `worker`.
- Empty results return empty arrays. No database migration is required.

Example response:

```json
{
  "updatedAt": "2026-01-01T12:00:00.000Z",
  "solo": [],
  "pplns": []
}
```
