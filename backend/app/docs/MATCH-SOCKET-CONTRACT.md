# Match Socket.IO Contract Proposal

## Scope and identity

- Transport is the existing authenticated Socket.IO connection.
- `sessionId` is the database `Match.id`; it identifies a race session for
  every event in this contract.
- A match may belong to a room (`roomId` is a number) or be a Quick Race
  (`roomId` is `null`). A Quick Race does not create a persistent lobby.
- This contract starts after the server has created the `Match` and its
  `MatchParticipant` rows. Quick Race queueing and the `match:found` event are
  defined in [QUICK-RACE-API-CONTRACT.md](./QUICK-RACE-API-CONTRACT.md).
- User identity always comes from the verified access token in
  `client.data.user`. Never accept a user ID from an event payload.

## Event summary

| Direction | Event | Payload / response |
|---|---|---|
| Server → participant | `match:starting` | `{ sessionId }` |
| Server → participant | `match:found` | Quick Race pairing result; see the Quick Race API contract |
| Client → server | `match:sync` | `{ sessionId }`; server replies with `match:snapshot` |
| Server → client | `match:snapshot` | Authoritative match state and the caller's input state |
| Client → server | `race:started` | `{ sessionId, observedStartAt }` |
| Client → server | `race:progress` | `{ sessionId, sequence, actions }`; Socket.IO acknowledgement |
| Server → match | `race:state` | `{ sessionId, players: [{ id, progress }] }` |
| Client → server | `race:finish` | `{ sessionId, progress, wpm, accuracy, mistakes }`; metrics are telemetry only |
| Server → match | `race:results` | `{ sessionId, ranking }` |
| Server → client | `match:error` / `race:error` | `{ sessionId?, code, message }` |

Socket.IO event names identify messages. Do not wrap payloads in a `{ type }`
envelope.

## Connection, start, and synchronization

1. The client connects with the access token in Socket.IO `auth.token`.
2. After creating the match and participants, the server emits the appropriate
   notification to each participant's private `user:<userId>` room. For Quick
   Race, `match:found` carries the queue and opponent details; `match:starting`
   is a separate race lifecycle notification with only the session ID:

   ```json
   { "sessionId": 500 }
   ```

3. The client opens `/match/500` and requests a snapshot:

   ```json
   { "sessionId": 500 }
   ```

4. The server validates the session ID and confirms that the authenticated
   user has a `MatchParticipant` row for that match. It joins the socket to
   `match:500` only after authorization succeeds, then emits
   `match:snapshot` to that socket.
5. On reconnect, the client sends `match:sync` again. It uses the snapshot to
   restore its state. Syncing another match leaves the socket's previous
   `match:<sessionId>` room after the new match is authorized.

The snapshot has the same shape for room matches and Quick Races. Only
`roomId` differs:

```json
{
  "sessionId": 500,
  "roomId": null,
  "selfId": 7,
  "phase": "countdown",
  "passage": "cat",
  "duration": 60,
  "serverNow": 1800000000000,
  "startAt": 1800000003000,
  "endAt": 1800000063000,
  "players": [
    { "id": 7, "name": "Othman", "progress": 0, "hasStarted": false },
    { "id": 9, "name": "Sara", "progress": 0, "hasStarted": false }
  ],
  "selfInput": {
    "typed": "",
    "correctAttempts": 0,
    "mistakes": 0,
    "lastProcessedSequence": 0
  },
  "ranking": null
}
```

Fields:

- `sessionId`: match ID.
- `roomId`: room ID for a room match, otherwise `null`.
- `selfId`: authenticated caller's user ID.
- `phase`: `countdown`, `running`, `finished`, or `aborted`. A sync always
  identifies an existing match, so there is no `waiting` phase here.
- `passage` and `duration`: the exact stored `Match.paragraphText` and
  `Match.maxTime` used for this match.
- `serverNow`, `startAt`, and `endAt`: Unix epoch milliseconds. The server
  sets `startAt`; `endAt = startAt + duration * 1000`.
- `players`: every match participant, with server-calculated progress and
  whether that participant reported `race:started`.
- `selfInput`: only the caller's accepted text and input counters.
- `ranking`: `null` before results exist; otherwise the final ranking.

## Clock and `race:started`

The server commits the match before notifying participants. It sets
`startAt` to the server's current time plus the three-second countdown and
stores it on the match. The server transitions the match to `RACING` at
`startAt`; the client does not start or extend the clock.

When the frontend unlocks typing, it sends:

```json
{ "sessionId": 500, "observedStartAt": 1800000003000 }
```

`observedStartAt` is informational only. The server authenticates the caller,
validates that they participate in the match, and records their `hasStarted`
flag. It must not use the client timestamp to set the race clock.

`match:found` reports the pairing result; `match:starting` reports the race
lifecycle. They are distinct events with distinct payloads and timing.

## Progress input

The frontend sends ordered action batches, at most once per 100 ms when it has
input to send:

```json
{
  "sessionId": 500,
  "sequence": 1,
  "actions": [
    { "kind": "type", "character": "x" },
    { "kind": "type", "character": "c" },
    { "kind": "deleteCharacter" },
    { "kind": "type", "character": "c" }
  ]
}
```

Supported actions:

- `{ "kind": "type", "character": "x" }`: exactly one character.
- `{ "kind": "deleteCharacter" }`: Backspace behavior.
- `{ "kind": "deleteWord" }`: Ctrl+Backspace behavior.

Input rules:

1. The server checks the match, participant, phase, sequence, action shapes,
   batch size, and rate limit before changing state.
2. A wrong character blocks further progress. Typing while blocked records
   another mistake. A deletion clears the blocked character; otherwise it
   applies the frontend's character/word deletion behavior. Deletion never
   removes previously counted mistakes.
3. Correct input advances the accepted passage prefix. Progress is calculated
   by the server from that prefix; client-reported progress is ignored.
4. Repeated or older sequences are not applied twice. Out-of-order sequences
   are rejected without mutating input state.
5. The server acknowledges each batch with:

   ```json
   {
     "ok": true,
     "sessionId": 500,
     "lastProcessedSequence": 1,
     "typed": "c",
     "correctAttempts": 1,
     "mistakes": 2
   }
   ```

   Invalid batches receive the same fields with `ok: false`, plus stable
   `code` and `message` values. The frontend must use the acknowledgement as
   the source of truth for its local input state.
6. After an accepted batch, the server broadcasts `race:state` to
   `match:<sessionId>`:

   ```json
   {
     "sessionId": 500,
     "players": [
       { "id": 7, "progress": 33.33 },
       { "id": 9, "progress": 66.67 }
     ]
   }
   ```

## Finishing and results

After the final progress batch is acknowledged, the client sends:

```json
{
  "sessionId": 500,
  "progress": 100,
  "wpm": 12,
  "accuracy": 60,
  "mistakes": 2
}
```

These client metrics are telemetry only. The server accepts completion only
if its own state shows the full passage was accepted. The server computes
official progress, accuracy, WPM, completion time, and placement; every match
participant appears in the result. At `endAt`, unfinished participants are
ranked from their last accepted state.

After finalization succeeds, the server broadcasts `race:results` to
`match:<sessionId>`:

```json
{
  "sessionId": 500,
  "ranking": [
    { "id": 9, "placement": 1, "progress": 100, "wpm": 18, "accuracy": 100, "mistakes": 0 },
    { "id": 7, "placement": 2, "progress": 100, "wpm": 12, "accuracy": 60, "mistakes": 2 }
  ]
}
```

The frontend confirms this ranking order for completed players:

1. Earlier finish time ranks first.
2. If finish times are equal, fewer mistakes ranks first, then higher accuracy.
3. If those values are also equal, the server chooses a random order for that
   match's final results.
4. A player who misses the ten-second reconnect window is placed last.

Players who reach the deadline without finishing are ordered by accepted
progress, then user ID. This fallback order is confirmed by the team.

## Disconnects, authorization, and errors

- Only authenticated match participants may sync, report `race:started`, send
  progress, or finish. Identity comes from the verified token.
- The server authorizes a socket before joining `match:<sessionId>`; progress
  and result broadcasts are scoped to that match room.
- A disconnect starts a ten-second grace period. Reconnecting and syncing the
  same match in time cancels the forfeit. A socket disconnect does not delete
  a room participant.
- Race input is held in process memory. On process startup, active persisted
  matches left by a previous process are marked `ABORTED`. A room match returns
  its room to `WAITING` and clears player readiness, so players can start a new
  match. A participant syncing an aborted match receives a snapshot with
  `phase: "aborted"`. Accepted typing is not restored.
- Sync and event errors use `match:error` or `race:error` with `{ sessionId?,
  code, message }`. Progress validation errors use its acknowledgement shape
  with `ok: false`.
- The server never trusts client-supplied user IDs, clock values, progress,
  WPM, accuracy, mistakes, or completion claims for persisted results.

## Rating proposal

Quick Races change Elo. Room matches never change Elo. The server determines
the match type from persisted match data (`roomId: null` means Quick Race); the
client does not submit or choose whether a match is rated.

Use standard two-player Elo with `K = 32`. For ratings `R_A` and `R_B`, the
expected scores are:

```text
E_A = 1 / (1 + 10^((R_B - R_A) / 400))
E_B = 1 - E_A
```

The actual score is `S = 1` for a win, `0` for a loss, or `0.5` for a draw.
Calculate each rating change as `K * (S - E)` and add it to that player's
rating. Ratings are stored as integers, so round one player's change to the
nearest whole point and apply the opposite change to the opponent to preserve
the zero-sum total. An unfinished player or a player who forfeits loses to a
player who finishes. If neither player finishes, the match has no winner and
no Elo change is applied. Room matches never affect ratings.
