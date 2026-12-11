# Matches Module

## Purpose

The Matches module exposes stored match details to players who participated in
that match. It reads the paragraph saved at match creation, so custom text is
returned exactly as played.

## How it works

`MatchesController` validates the match ID and gets the caller ID from the access
token. `MatchesService` checks participant membership in the database and maps
the stored match into the API response.

## Endpoints

| Method | Path | Auth | Role | What it does |
|---|---|---|---|---|
| POST | `/api/match/join` | Bearer token | Player | Starts or recovers a Quick Race search; pairs eligible players |
| DELETE | `/api/match/leave` | Bearer token | Player | Cancels the caller's search by `queueId` |
| GET | `/api/match/status` | Bearer token | Player | Recovers the caller's current Quick Race state |
| POST | `/api/rooms/:roomId/start` | Bearer token | Room owner | Selects the room paragraph and creates a match |
| GET | `/api/matches/:matchId` | Bearer token | Match participant | Returns match details and players |
| GET | `/api/matches/:matchId/results` | Bearer token | Match participant | Returns final results after the match ends |

### `POST /api/match/join`

Takes no request body. Returns either a `searching` response with `queueId`,
`joinedAt`, and `expiresAt`, or a `matched` response with `queueId`,
`sessionId`, and the opponent's public profile and Elo rating. A second join
while searching returns the same queue state. Once paired, the service creates
one roomless match with two participant rows in a transaction, then emits
`match:found` to each player's private socket room.

Errors: `401 UNAUTHENTICATED`, `409 ALREADY_IN_ROOM`, and
`409 NO_PARAGRAPH_AVAILABLE`.

### `DELETE /api/match/leave`

Requires `{ "queueId": "..." }`. It returns `cancelled` for the same active
search, the existing terminal state for a repeated cancellation, or the full
`matched` response if pairing committed first. A stale queue ID returns
`409 QUEUE_MISMATCH`; a malformed body returns `400 INVALID_REQUEST`.

### `GET /api/match/status`

Returns `idle`, `searching`, `matched`, `cancelled`, or `timeout`. It also
recovers an active persisted roomless match after a backend restart. Queue
searches themselves are process-local and do not survive restarts.

### `POST /api/rooms/:roomId/start`

Returns `{ matchId, roomId, status: "starting", paragraph, maxTime, players }`.
The caller must own a waiting room with at least two active players, and every
active player must be ready. Random rooms choose a stored paragraph matching
their difficulty; custom rooms use their configured text exactly. The selected
text is copied into the match so later reads return what players raced on.

Errors: `400 INVALID_CONFIG`, `401 UNAUTHENTICATED`, `403 NOT_ROOM_OWNER`,
`404 ROOM_NOT_FOUND`, `409 ROOM_NOT_WAITING`, `409 NOT_ENOUGH_PLAYERS`,
`409 PLAYERS_NOT_READY`, and `409 NO_PARAGRAPH_AVAILABLE`.

### `GET /api/matches/:matchId`

Returns `{ matchId, roomId, status, paragraph, maxTime, startedAt, players }`.
The paragraph contains `paragraphId` (null for custom text) and the exact stored
text. Status values are lowercase. A caller who is not a participant receives
the same `404 MATCH_NOT_FOUND` response as an unknown match ID.

### `GET /api/matches/:matchId/results`

Returns `{ matchId, roomId, status: "finished", winnerId, endedAt, results }`.
Each result includes `userId`, `username`, `wpm`, `accuracy`, `position`, and
`finishedAt`. A nonparticipant or unknown match receives `404 MATCH_NOT_FOUND`;
an unfinished or aborted match receives `409 MATCH_NOT_FINISHED`.

## Data model

Reads and writes `Match`, `MatchParticipant`, `RoomParticipant`, `Paragraph`,
and the participating users' public profile and Elo fields. Finalizing a
Quick Race also updates both players' Elo ratings in the same transaction as
the match results. Room matches never change Elo.

## Rules

1. Match data is returned only when the authenticated user has a participation row.
2. The API returns `Match.paragraphText`; it never selects a replacement paragraph.
3. The caller identity comes only from the access token.
4. Starting a match creates its participant rows and updates the room in one transaction.
5. Quick Race searches are kept in memory for one backend instance and expire after 120 seconds.
6. Quick Race pairing expands the allowed Elo difference with wait time; match creation and both participant rows commit before `match:found` is published.
7. Cancellation is serialized with pairing; a match that commits first takes precedence over cancellation.
8. During a race, `MatchesSessionService` accepts ordered input batches and calculates progress and results from server-owned input state.
9. Elo changes use standard two-player Elo with K = 32, and only for matches with `roomId = null`.
10. Match finalization is claimed through a conditional status update; participant results and any Quick Race rating changes commit together, preventing duplicate Elo updates.

## Live race messages

The authenticated Socket.IO contract is in [`docs/MATCH-SOCKET-CONTRACT.md`](../../docs/MATCH-SOCKET-CONTRACT.md).
After `match:sync`, the socket joins `match:<sessionId>` and receives a
`match:snapshot`. The client sends `race:progress` batches with an increasing
sequence number. The server validates each batch, acknowledges the accepted
input, and broadcasts the resulting progress as `race:state`.

The server owns the three-second start countdown and match deadline. A player
can send `race:finish` only after the server has accepted the whole passage.
When everyone finishes or forfeits, or the deadline expires, the service saves
the ranking through `MatchesService.finalizeMatch` and broadcasts
`race:results`. A disconnected player has ten seconds to reconnect before
being marked as forfeited.

Race input and reconnect grace timers live in memory on this backend process.
When the service starts, active matches left by a previous process are marked
aborted. Room matches return to the waiting state and players can start again;
accepted typing is not restored. The final results endpoint is participant-
only. Quick Races use standard two-player Elo with K = 32; room matches are
never rated. If nobody finishes and nobody forfeits, there is no winner and
ratings do not change.

For input handling, a wrong character blocks typing until the player deletes;
deletion clears the blocked character before removing accepted text. Backspace
removes one accepted character, and Ctrl+Backspace removes the previous word.
Progress is the accepted passage prefix. WPM and accuracy are calculated from
the server's accepted character and mistake counts.

## Decisions / Contract concerns

Private room starts emit `match:starting` through Socket.IO. Quick Race emits a
separate `match:found` event. Queue state is process-local, so it is lost on
backend restart; persisted active matches remain available through match
snapshots. Quick Race currently uses a 60-second limit and selects from all
stored paragraphs because the API proposal does not specify those settings.
Race results follow the frontend-confirmed ranking: completed players are
ordered by finish time, then fewer mistakes, then higher accuracy, then random
order. Forfeits rank last. Players who reach the deadline without finishing
are currently ordered by progress and then user ID; this tie-break still needs
frontend confirmation.

## Try it

```sh
curl -X POST http://localhost:3000/api/rooms/42/start \
  -H 'Authorization: Bearer <access-token>'

curl http://localhost:3000/api/matches/500 \
  -H 'Authorization: Bearer <access-token>'
```
