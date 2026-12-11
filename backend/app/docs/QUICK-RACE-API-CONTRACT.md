# Quick Race API Contract

## Scope

Quick Race is a rated one-versus-one mode. The backend queues the authenticated
player, selects an opponent, creates a roomless `Match` and its participants,
and notifies both players. The frontend displays the found opponent and then
navigates to the existing match page. The race lifecycle and socket snapshot
are defined in [MATCH-SOCKET-CONTRACT.md](./MATCH-SOCKET-CONTRACT.md).

This contract uses:

- `queueId`: opaque string identifying one search attempt.
- `sessionId`: numeric `Match.id`, used in request/response JSON and match
  socket payloads.
- `matchId` remains in the existing route `/api/matches/:matchId`; this route
  path is not renamed by this contract.
- User identity and Elo rating come from backend state, never from the request.

The existing match detail route remains `GET /api/matches/:matchId` with that
exact path parameter. Its JSON response uses `sessionId` as the match identifier
and may return `roomId: null` for a Quick Race; this contract does not rename
the route.

## HTTP conventions

All endpoints require the existing access token:

```http
Authorization: Bearer <accessToken>
```

Successful responses use HTTP 200. Dates are UTC ISO 8601 strings. HTTP errors
use the standard envelope:

```json
{
  "error": {
    "code": "UNAUTHENTICATED",
    "message": "Authentication required."
  }
}
```

## Start or recover a search

### `POST /api/match/join`

No request body. Starts a rated search for the authenticated user, or returns
their existing searching/matched state.

**Searching response:**

```json
{
  "status": "searching",
  "queueId": "queue-123",
  "joinedAt": "2026-12-09T15:00:00Z",
  "expiresAt": "2026-12-09T15:02:00Z"
}
```

**Matched response:**

```json
{
  "status": "matched",
  "queueId": "queue-123",
  "sessionId": 42,
  "opponent": {
    "id": 15,
    "username": "player2",
    "avatarUrl": null,
    "eloRating": 1250
  }
}
```

A repeated join while searching returns the same queue ID and timestamps. If
the player already has an active rated match, return that match rather than
creating a second queue entry or match.

| HTTP | Code | Meaning |
|---|---|---|
| 401 | `UNAUTHENTICATED` | Missing or invalid access token |
| 409 | `ALREADY_IN_ROOM` | Player belongs to a private room |
| 429 | `TOO_MANY_ATTEMPTS` | Search request rate limit exceeded |
| 500 | `INTERNAL_ERROR` | Unexpected failure |

## Cancel a search

### `DELETE /api/match/leave`

The queue ID ensures a delayed cancellation cannot cancel a newer search.

**Request body:**

```json
{ "queueId": "queue-123" }
```

**Cancelled response:**

```json
{ "status": "cancelled", "queueId": "queue-123" }
```

If pairing already committed, return the full `matched` response instead.
Repeated cancellation of the same attempt returns its existing terminal
state. Cancellation must be serialized against pairing; a committed match
wins over a later cancellation.

| HTTP | Code | Meaning |
|---|---|---|
| 400 | `INVALID_REQUEST` | Missing or malformed `queueId` |
| 401 | `UNAUTHENTICATED` | Missing or invalid access token |
| 409 | `QUEUE_MISMATCH` | Stale or different search attempt |
| 500 | `INTERNAL_ERROR` | Unexpected failure |

## Recover current state

### `GET /api/match/status`

No request body. Returns the authoritative state after reload, reconnect, a
missed event, or an ambiguous HTTP failure.

Terminal/idle responses:

```json
{ "status": "idle" }
```

```json
{ "status": "cancelled", "queueId": "queue-123" }
```

```json
{ "status": "timeout", "queueId": "queue-123" }
```

For searching and matched states, return exactly the respective response
shape from `POST /api/match/join`. Retain terminal search state long enough for
the frontend to recover it. Recover active rated matches from persisted match
data.

| HTTP | Code | Meaning |
|---|---|---|
| 401 | `UNAUTHENTICATED` | Missing or invalid access token |
| 500 | `INTERNAL_ERROR` | Unexpected failure |

## Matchmaking policy

Pairing is automatic; there is no acceptance step. Maximum Elo difference
expands with search time:

| Waiting time | Maximum Elo difference |
|---|---:|
| 0 to under 15 seconds | 100 |
| 15 to under 30 seconds | 200 |
| 30 to under 60 seconds | 400 |
| 60 to under 120 seconds | 800 |

Search expires after 120 seconds. The backend uses trusted ratings and
reevaluates eligible waiting players as ranges expand. Proposed compatibility
rule: both players' current ranges must permit the pairing.

A waiting player's authenticated connection may be absent for up to ten
seconds before the entry is removed, subject to the search deadline. Do not
pair a disconnected waiting player.

Queue state may use an in-memory map for a single backend instance. Persist
matches, participants, and rating results. Waiting searches may be lost on
restart; active matches must remain recoverable.

## Socket events

Use the existing authenticated Socket.IO connection and private user rooms.

### `match:found` — pairing result

Emit to both participants only after the roomless match and both participant
rows have committed. Both receive the same `sessionId`, their own `queueId`,
and the other player as `opponent`:

```json
{
  "queueId": "queue-123",
  "sessionId": 42,
  "opponent": {
    "id": 15,
    "username": "player2",
    "avatarUrl": null,
    "eloRating": 1250
  }
}
```

The frontend reconciles this with the HTTP response and deduplicates by
`sessionId`. It shows the Match Found state for three seconds, then navigates
to the existing `/match/:matchId` route with the returned `sessionId` as the
route value, using history replacement. If recovering an already-started match,
it skips the presentation delay.

### `match:starting` — race lifecycle notification

This is a separate event from `match:found`. It signals that the race lifecycle
is starting; it is not the matchmaking result and does not carry queue or
opponent details.

```json
{ "sessionId": 42 }
```

The server emits it to each authenticated participant's private user room.
Its exact timing relative to the three-second Match Found presentation and
the authoritative `startAt` must be coordinated with the Match page. It must
not cause the client to set or extend the server clock. The match snapshot and
clock behavior are in [MATCH-SOCKET-CONTRACT.md](./MATCH-SOCKET-CONTRACT.md).

### `matchmaking:timeout` — search expiry

Emit to the affected user only after the queue entry has atomically expired:

```json
{
  "queueId": "queue-123",
  "reason": "NO_OPPONENT_FOUND"
}
```

Ignore timeout events for stale queue IDs. HTTP status remains authoritative
if an event is missed.

## Integration responsibilities

Backend:

- Enforce eligibility, one active queue entry per user, and atomic pairing.
- Reserve both users and create one rated roomless match plus its participants
  before publishing `match:found`; roll back reservations on failure.
- Prevent a user from joining a private room while searching and from
  searching while belonging to a private room, including concurrent requests.
- Serialize cancellation and expiry against pairing.
- Reevaluate waiting players as their Elo ranges expand.
- Recover active rated matches after backend restart.

Frontend:

- Register socket listeners before calling `POST /api/match/join`.
- Prevent duplicate clicks and reconcile an event that arrives before the HTTP
  response.
- Treat matched, cancelled, timeout, and idle as authoritative server states.
- On reconnect, call `GET /api/match/status`; do not poll continuously.
- On network failure or ambiguous cancellation, recover status before
  assuming the search failed.

## Decisions still requiring confirmation

1. Confirm the `/api/match/*` route paths and the `sessionId` JSON field with
   both teams.
2. Confirm `match:found` versus `match:starting` timing, especially the three-
   second Match Found presentation and when the race clock begins.
3. Confirm Elo range compatibility, private-room exclusion, and disconnect
   behavior for a player who is searching.
4. Confirm stable error codes, terminal queue-state retention, and active
   match recovery implementation.
5. Confirm how a forfeit affects rating.
