# Plan.md — ft_transcendence backend, built step by step

> **For Codex CLI.** This plan mirrors the Notion workspace "ft_transcendence" (databases: Phases, Tasks, Decisions). Phases and tasks are in the same order as Notion. Every task is split into **steps small enough to understand and check on their own**.
>
> **How to work:** do **one step per run**, in order. Finish it, run the checks, write its README, tick the box in section 6, then **stop and report**. Never start the next step on your own.
>
> **Prompt to use each time:**
> ```text
> Read AGENTS.md and Plan.md. Do the next unchecked step only, then stop and report.
> ```

---

## 1. Ground rules

1. **One step per run.** Small diffs. No work outside the current step.
2. **Inspect first.** If something a step asks for already exists (some Notion tasks are already Done), **verify it and fix only the gaps**. Do not recreate it.
3. **Explain as you build.** Every module gets a `README.md` (template in section 3) written in plain language: what it is for, how the pieces connect, how to try it.
4. **Test what you build.** Unit tests for services, e2e tests (Supertest) for endpoints. A step is not done with failing tests.
5. **No secrets in git.** Configuration comes from `.env` through `@nestjs/config`. Keep `.env.example` current.
6. **Schema changes are migrations.** Never edit a migration that was already applied; add a new one. Schema work normally lives in Phase 1.
7. **The frontend contract wins for rooms, matches and room WebSocket messages** (steps 4.1, 4.2, 5.1, 5.2). Use the exact paths, field names, lowercase enum values and error codes written here. If you think the contract is wrong, implement it anyway and list the concern in that module's README under "Contract concerns".
8. When something is ambiguous, pick the simplest option, write it under "Decisions" in the README, and keep going. Ask only when blocked.

---

## 2. Conventions (apply everywhere)

**Stack:** NestJS (REST), Prisma, PostgreSQL, Passport (JWT + Google OAuth), `class-validator` / `class-transformer`, Jest + Supertest, `@nestjs/swagger`, plain WebSocket (`ws` / `@nestjs/platform-ws`) for real-time.

**Folder layout**
```
src/
  config/  prisma/  common/  health/
  auth/  users/  friends/  paragraphs/  rooms/  matches/
  realtime/  admin/
Dockerfile  docker-compose.yml  docker/entrypoint.sh
prisma/    schema.prisma, migrations/, seed.ts, README.md
docs/      design notes and proposals
test/      e2e tests
```
Each module: `<name>.module.ts`, `.controller.ts`, `.service.ts`, `dto/`, `*.spec.ts`, `README.md`.

**Rules**
- **Prefix:** every route is served under `/api` (except `/health`).
- **DTOs everywhere:** global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.
- **Thin controllers:** logic lives in services; only services use `PrismaService`.
- **Identity comes only from the access token** (`Authorization: Bearer <token>`). No endpoint accepts `userId`, `ownerId`, `username` or `rating` to decide who the caller is.
- **Never return** password hashes, refresh-token hashes, or other users' emails.
- **Error envelope (contract):** every error is `{ "error": { "code": "ROOM_FULL", "message": "This room is full." } }`, produced by one global exception filter and an `AppException(status, code, message)` class. Validation failures → `400 VALIDATION_ERROR` (`INVALID_CONFIG` for room config); missing or bad token → `401 UNAUTHENTICATED`; Prisma `P2002` → `409 CONFLICT`, `P2025` → `404 NOT_FOUND`.
- **Enum casing:** the API uses lowercase (`waiting`, `medium`, `random`); Prisma enums are UPPERCASE. Convert in one mapper per module.
- **Lists are paginated:** `?page=1&limit=20` (max 100) → `{ data, page, limit, total }`.
- **Swagger** decorators on every route; UI at `/docs`.
- **Passwords:** hashed with `argon2`.

**Definition of done (every step)**
- [ ] `npm run build` and `npm run lint` pass
- [ ] unit and e2e tests for the step pass
- [ ] new endpoints appear correctly in Swagger
- [ ] the README for the module is written
- [ ] box ticked in section 6
- [ ] short report posted (format in `AGENTS.md`)

---

## 3. README template (`src/<module>/README.md`)

```markdown
# <Module name>

## Purpose
Two or three plain sentences: what this is and why it exists.

## How it works
A short walkthrough of the main flow, mentioning the files involved.

## Endpoints
| Method | Path | Auth | Role | What it does |
|---|---|---|---|---|
(Then, for each: request fields, response example, possible errors.)

## Data model
Which Prisma models it reads or writes.

## Rules
Numbered business rules the service enforces.

## Decisions / Contract concerns
Choices made where the plan was ambiguous, and why.

## Try it
Commands and example `curl` calls.
```

---

## 4. Data model reference (built in Phase 1)

All join tables are **explicit models** because they carry data. Prisma enums are native Postgres enums.

| Model | Fields | Relations / constraints |
|---|---|---|
| **User** | id, username (unique), email (unique), passwordHash?, googleId? (unique), avatarUrl?, role `UserRole`, eloRating (default 1000), status `AccountStatus`, suspendedUntil?, refreshTokenHash?, createdAt | has many friendships (two named relations), owned rooms, room memberships, match participations |
| **Friendship** | id, requesterId, addresseeId, pairLowId, pairHighId, status `FriendshipStatus`, createdAt, respondedAt? | two relations to User named `"Requested"` and `"Received"`; unique directed and canonical user pairs |
| **Room** | id, roomCode (unique, 6 chars), ownerId, maxPlayers (2–4), paragraphMode `ParagraphMode`, difficulty `Difficulty`?, customParagraph?, maxTime (seconds), status `RoomStatus`, currentMatchId?, createdAt | owner User, participants, matches |
| **RoomParticipant** | id, roomId, userId, isReady (default false), joinedAt, leftAt? | `@@unique([roomId, userId])`; "active" means `leftAt IS NULL` |
| **Paragraph** | id, text, difficulty `Difficulty`, language, createdById?, createdAt | used by matches |
| **Match** | id, roomId, paragraphId? (null for custom text), paragraphText (exact text used), maxTime, status `MatchStatus`, startedAt?, endedAt?, winnerId? | room, paragraph?, participants |
| **MatchParticipant** | id, matchId, userId (required), wpm (default 0), accuracy (default 0), position?, finishedAt? | match, user; `@@unique([matchId, userId])` (a player appears once per match) |

**Enums:** `UserRole {PLAYER, ADMIN}`, `AccountStatus {ACTIVE, SUSPENDED, BANNED}`, `FriendshipStatus {PENDING, ACCEPTED, DECLINED, BLOCKED}`, `ParagraphMode {RANDOM, CUSTOM}`, `Difficulty {EASY, MEDIUM, HARD}`, `RoomStatus {WAITING, STARTING, RACING, CLOSED}`, `MatchStatus {STARTING, RACING, FINISHED, ABORTED}`.

**Rooms are persistent lobbies** (accepted decision): one Room hosts many sequential Matches, so a room is not closed when a match ends.

**API ↔ DB mapping for room payloads:** `player.id` = `User.id`, `player.name` = `User.username`, `player.rating` = `User.eloRating`.

---

## 5. Steps, phase by phase

Each step names its Notion task. Estimates are from Notion.

---

### Phase 0 — Foundations
*Goal: an empty but healthy NestJS + Postgres + Prisma project you can run and understand.*

#### Step 0.1 — Init repo and NestJS project (`nest new`)  · Notion: **Done** · 2h
**In plain words:** the empty application skeleton.
- If the project does not exist: create it with the Nest CLI (npm), `git init`, a proper `.gitignore`, TypeScript `strict` on.
- Install `@nestjs/config`. Add scripts: `start:dev`, `build`, `lint`, `test`, `test:e2e`.
- Remove the sample hello-world controller once real modules exist (leave it for now).
- **Verify:** `npm run start:dev` starts; `npm run build` and `npm run lint` pass.
- **README:** root `README.md` with prerequisites, install, run, and a table of all npm scripts.

#### Step 0.2 — docker-compose with PostgreSQL and env files  · Notion: **Done** · 2h
**In plain words:** a database you can start with one command.
- `docker-compose.yml` with a `postgres` service, a named volume, and a healthcheck.
- `.env.example` listing every variable used by this plan: `DATABASE_URL`, `PORT`, `NODE_ENV`, `JWT_ACCESS_SECRET`, `JWT_ACCESS_TTL`, `JWT_REFRESH_SECRET`, `JWT_REFRESH_TTL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`, `FRONTEND_URL`, `CORS_ORIGIN`, `UPLOAD_DIR`, `ROOM_CUSTOM_PARAGRAPH_MIN`, `ROOM_CUSTOM_PARAGRAPH_MAX`, `ROOM_MAX_TIME_MIN`, `ROOM_MAX_TIME_MAX`. Copy to `.env` (git-ignored).
- **Verify:** `docker compose up -d` and you can connect with `psql`.
- **README:** add a "Database" section to the root README.

#### Step 0.3 — prisma init, PrismaModule and PrismaService  · Notion  · 2h
**In plain words:** how the app talks to the database.
- Install `prisma` and `@prisma/client`; `npx prisma init`; point it at `DATABASE_URL`.
- `src/prisma/`: a **global** `PrismaModule` exporting `PrismaService` (extends `PrismaClient`, connects on module init, disconnects on shutdown).
- **Verify:** the app starts and `PrismaService` can run `SELECT 1`.
- **README:** `src/prisma/README.md` explaining the service and the migration workflow (`migrate dev`, `migrate deploy`, `migrate reset`).

#### Step 0.4 — App conventions  · *added, not in Notion* · ~3h
**In plain words:** the rules every later module relies on, set up once.
- Validated config at boot (Joi or class-validator): the app refuses to start if a required variable is missing.
- Global prefix `/api` (exclude `health`), global `ValidationPipe`, `AppException`, and the error-envelope filter from section 2 (including Prisma error mapping).
- Swagger at `/docs`. `GET /health` (outside the prefix) checks the database.
- Make sure ESLint and Prettier scripts work (they were in the original Notion plan but are no longer listed).
- **Verify:** `GET /health` → 200; a request with a bad body returns the error envelope; `/docs` loads.
- **README:** `src/common/README.md` documenting the error format, the pagination helper, and the enum-mapper pattern.

#### Step 0.5 — Containerize the backend  · *added, not in Notion* · ~3h
**In plain words:** the API runs in a container next to Postgres, so `docker compose up` starts everything and every later step works the same on any machine.

**Files to create:** `Dockerfile`, `.dockerignore`, `docker/entrypoint.sh`, and extend `docker-compose.yml` (keep the `db` service from 0.2, add `backend`).

**Dockerfile (multi-stage, two targets):**
- Base image `node:20-bookworm-slim` plus `openssl` (use *slim*, not *alpine*: Prisma and `argon2` have native parts that are painful on alpine).
- `dev` target: installs all dependencies, runs `npm run start:dev` (hot reload).
- `prod` target: builds with `npm run build`, prunes dev dependencies, copies only `dist/`, `prisma/` and `package*.json`, runs as the non-root `node` user, command `node dist/main`. Because `prod` runs `prisma migrate deploy`, make sure the `prisma` CLI is in `dependencies`, not `devDependencies`.

**`docker/entrypoint.sh`** (runs before the app starts, then `exec "$@"`): `npx prisma generate`, then `npx prisma migrate deploy` (applies existing migrations only; creating new ones stays a manual command).

**Compose `backend` service:**
- `build: { context: ., target: dev }`, `env_file: .env`, port `${PORT}:3000`.
- Override `DATABASE_URL` in `environment:` so the host is `db`, **not** `localhost` (inside a container, `localhost` is the container itself).
- `depends_on: db` with `condition: service_healthy`.
- Volumes: the project folder bind-mounted for hot reload, an anonymous `/app/node_modules` volume so the host's modules do not overwrite the container's, and a named `uploads` volume for avatars.
- WebSockets need nothing extra: they work through the same mapped port.

**Verify**
- `docker compose up --build` starts both services; `curl localhost:3000/health` returns 200.
- Edit a source file and the API restarts by itself.
- `docker compose exec backend npx prisma migrate dev` creates a migration; `docker compose exec backend npx prisma db seed` seeds.
- `docker compose down` then `up` again: the data is still there; `docker compose down -v` wipes it.
- `docker build --target prod .` succeeds.

**Daily commands to document in the README:** `docker compose up`, `docker compose logs -f backend`, `docker compose exec backend sh`, and running tests inside the container (`docker compose exec backend npm test`).
**Gotchas to document:** after changing `schema.prisma`, run `npx prisma generate` in the container (the entrypoint does it on restart); on Linux, bind-mount permission errors are fixed with `user: "${UID}:${GID}"` in compose.
**README:** update the root `README.md` with the two ways to run the project (everything in Docker, or only the database in Docker and the API on the host).

---

### Phase 1 — Schema
*Goal: the whole database, designed once, with data to play with.*

#### Step 1.1 — Prisma models: User, Friendship + first migration  · Notion: Backlog · 3h
**In plain words:** people and who is friends with whom.
- Write `User`, `Friendship` and the enums they need from section 4. Friendship needs the **two named relations** (`"Requested"`, `"Received"`), otherwise Prisma cannot tell them apart.
- Migration name: `init_users_friendships`.
- **Verify:** `npx prisma migrate dev` succeeds and the tables exist.
- **README:** start `prisma/README.md` with a plain-language description of these two models.

#### Step 1.2 — Prisma models: Room, RoomParticipant, Paragraph, Match  · Notion: Backlog · 4h
**In plain words:** lobbies, who is in them, the texts to type, and the races.
- Add the four models and enums exactly as in section 4. Note: room settings live on `Room`; `Match.paragraphText` stores the exact text used so a custom paragraph is never lost; `Match.paragraphId` is nullable.
- Migration: `rooms_paragraphs_matches`.
- **README:** extend `prisma/README.md` (explain "active participant" and "persistent lobby").

#### Step 1.3 — Prisma model: MatchParticipant  · Notion: Backlog · 3h
**In plain words:** race results. Every participant is a real user.
- Add `MatchParticipant` exactly as in section 4. `userId` is **required** and the pair `(matchId, userId)` is unique. Migration: `results_tournaments`.
- *History note:* this step originally also created the Tournament models. The team dropped tournaments, so step 1.5 removes them from the schema with a new migration.
- **README:** extend `prisma/README.md`; add a Mermaid or text ER overview of all models.

#### Step 1.4 — Seed script: users, paragraphs, sample room  · Notion: Backlog · 3h
**In plain words:** realistic data so every later endpoint has something to show.
- Install `argon2`. `prisma/seed.ts` (idempotent, uses upserts): one admin (password from env), 5 players, 10 paragraphs across easy/medium/hard and two languages, one room with two players, and one finished match with results for both.
- Configure `prisma.seed` in `package.json`.
- **Verify:** `npx prisma migrate reset` runs cleanly and the data is there.
- **README:** how to reset and reseed, and the seed accounts.

#### Step 1.5 — Remove the Tournament models (cleanup)  · *added, not in Notion* · ~1h
**In plain words:** the team decided there are no tournaments. Step 1.3 already created their tables, so we remove them with a **new migration**. Never edit or delete the old migration files.
- In `schema.prisma`, delete `Tournament`, `TournamentParticipant`, the `TournamentStatus` enum, `Match.tournamentId` (and its relation), and the tournament relation on `User`.
- Run `npx prisma migrate dev --name remove_tournaments` and read the generated SQL: it should drop the two tables, the `tournamentId` column, and the enum type, and nothing else. If the database holds tournament rows they are deleted; that is expected (development data only).
- Search the whole repo for any other mention (`grep -ri tournament` over `src/`, `prisma/`, `test/`, `docs/`, README files, `.env.example`, Swagger tags) and remove what you find, including the seed script.
- **Verify:** `npx prisma migrate reset` completes and seeds cleanly; `npm run build`, lint and tests pass; the search above returns nothing outside the old migration files.
- **README:** update `prisma/README.md` (models list and ER overview) and note the removal.

---

### Phase 2 — Auth
*Goal: people can sign up, sign in, and the API knows who is calling and what they may do.*

#### Step 2.1 — JWT issue/refresh and auth guard  · Notion: **In review** · 4h
**In plain words:** the login system. If JWT work already exists, review it against this list and fix gaps.
| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/signup` | username, email, password; duplicates → `409` |
| POST | `/api/auth/signin` | returns `{ accessToken, refreshToken }` |
| POST | `/api/auth/refresh` | rotates the refresh token; reusing an old one revokes the session |
| POST | `/api/auth/logout` | clears the stored refresh hash |
| GET | `/api/auth/me` | the signed-in user's own data |
- Passwords hashed with argon2. Access token is short-lived (e.g. 15 min); refresh token longer (e.g. 7 days) and stored **hashed** on the user.
- Token payload `{ sub, role }`. A global `JwtAuthGuard` protects everything by default; `@Public()` opts a route out; `@CurrentUser()` reads the user.
- Suspended or banned users cannot sign in (`403 ACCOUNT_SUSPENDED`).
- **Verify:** e2e tests for signup, signin, refresh rotation, reuse detection, logout, wrong password, no token.
- **README:** `src/auth/README.md` with a plain explanation of the token flow.

#### Step 2.2 — Roles decorator and RolesGuard (Player/Admin)  · Notion: Backlog · 3h
**In plain words:** some routes are for admins only.
- `@Roles('ADMIN')` decorator and a global `RolesGuard` that runs after `JwtAuthGuard`; players get `403` on admin routes.
- **Verify:** e2e test with a throwaway admin-only test route (remove it afterwards).
- **README:** add a "Roles" section to `src/auth/README.md`.

#### Step 2.3 — Google OAuth strategy and callback  · Notion: Backlog · 6h
**In plain words:** "Login with Google".
- `GET /api/auth/google` redirects to Google; `GET /api/auth/google/callback` finds or creates the user by `googleId` (resolve username clashes by suffixing), then issues the same tokens as sign-in.
- Decision to document: after the callback, redirect to `FRONTEND_URL/auth/callback` with the tokens in the URL fragment (`#accessToken=...&refreshToken=...`). Confirm with the frontend team.
- **Verify:** unit test for find-or-create; manual test notes (OAuth cannot be fully automated). Mock the Google profile in tests.
- **README:** setup instructions (creating the Google app, callback URL, env vars).

---

### Phase 3 — Users & Social
*Goal: profiles, friends, and read-only history.*

#### Step 3.1 — Profile endpoints and avatar upload  · Notion: Backlog · 4h
| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/users` | ADMIN | paginated, `?search=` |
| GET | `/api/users/me` | user | own full profile |
| PATCH | `/api/users/me` | user | username (unique check) |
| POST | `/api/users/me/avatar` | user | multipart; jpeg/png/webp, max 2 MB; stored under `UPLOAD_DIR`, served at `/uploads`; the old file is deleted |
| GET | `/api/users/:id` | user | **public profile only**: username, avatar, elo, basic stats; no email |
- **README:** `src/users/README.md`.

#### Step 3.2 — Friend requests: send, accept, decline, remove  · Notion: Backlog · 5h
| Method | Path | Notes |
|---|---|---|
| POST | `/api/friends/requests` | `{ addresseeId }`; no self-requests; no duplicate in **either** direction |
| GET | `/api/friends/requests?direction=incoming\|outgoing` | pending requests |
| POST | `/api/friends/requests/:id/accept` | only the addressee |
| POST | `/api/friends/requests/:id/decline` | only the addressee |
| GET | `/api/friends` | accepted friends, paginated |
| DELETE | `/api/friends/:id` | remove an accepted friendship |
- Friends are found with an `OR` over requester and addressee. Document the states (`PENDING → ACCEPTED / DECLINED`).
- **README:** `src/friends/README.md` with a small state diagram.

#### Step 3.3 — Match history and leaderboard endpoints  · Notion: Backlog · 3h
| Method | Path | Notes |
|---|---|---|
| GET | `/api/users/:id/matches` | finished matches the user played; paginated; includes position, wpm, accuracy |
| GET | `/api/leaderboard` | ordered by `eloRating`, paginated |
- Built now against the seed data; they show real data once Phase 5 exists.
- **README:** add to `src/users/README.md`.

---

### Phase 4 — Rooms
*Goal: private lobbies you can create, join with a code, configure, ready up in, and leave — with live updates.*
**These two steps follow the frontend LeetSpeed contract exactly.**

#### Step 4.1 — Room REST: create, join, leave (RoomParticipant)  · Notion: Backlog · 5h
**In plain words:** the lobby API. Rooms are private and joined by a shareable code.

Room payload (`RoomDTO`), returned by create, get, join and edit:
```json
{
  "roomId": 42,
  "roomCode": "X7K29A",
  "ownerId": 1,
  "status": "waiting",
  "config": { "paragraphMode": "random", "difficulty": "medium", "paragraph": "", "maxTime": 60, "maxPlayers": 4 },
  "players": [ { "id": 1, "name": "Othman", "rating": 1240, "avatarUrl": null, "isReady": false } ],
  "currentMatchId": null
}
```
`players` = **active** participants only, ordered by `joinedAt`. Custom text: `paragraphMode: "custom"`, `difficulty: null`, `paragraph: "<text>"`.

| Method | Path | Success | Body |
|---|---|---|---|
| POST | `/api/rooms` | 201 `RoomDTO` | `{ paragraphMode, difficulty, paragraph, maxTime, maxPlayers }` |
| GET | `/api/rooms/:roomId` | 200 `RoomDTO` | none; members only |
| POST | `/api/rooms/join` | 200 `RoomDTO` | `{ "roomCode": "X7K29A" }` |
| PATCH | `/api/rooms/:roomId` | 200 `RoomDTO` | same fields as create; owner only |
| POST | `/api/rooms/:roomId/ready` | 200 `{ roomId, playerId, isReady, canStart }` | `{ "isReady": true }` |
| POST | `/api/rooms/:roomId/leave` | 200 `{ roomId, left, roomClosed, newOwnerId }` | none |

**Config validation (`400 INVALID_CONFIG`):** `paragraphMode` is `random` or `custom`; `random` needs `difficulty` in `easy|medium|hard` and `paragraph` empty; `custom` needs non-empty `paragraph` within `ROOM_CUSTOM_PARAGRAPH_MIN/MAX` (default 20–1000 chars) and `difficulty` null; `maxTime` is an integer within `ROOM_MAX_TIME_MIN/MAX` (default 15–300 s); `maxPlayers` is 2, 3 or 4.

**Rules**
1. **Create:** one transaction inserts the room and the owner's participant row. `roomCode` = 6 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, unique (retry on collision). Status `waiting`.
2. **Get:** active members only (`403 NOT_ROOM_PARTICIPANT`); unknown id `404 ROOM_NOT_FOUND`.
3. **Join:** uppercase the code. Unknown → `404 ROOM_NOT_FOUND`; not `waiting` → `409 ROOM_NOT_WAITING`; full → `409 ROOM_FULL`. Already an active member → return the room unchanged (no duplicate). Capacity check and insert share one transaction that locks the room row.
4. **Rejoin after leaving:** allowed while `waiting`; reuse the old row with `leftAt = null`, `joinedAt = now`, `isReady = false`.
5. **Edit:** owner only (`403 NOT_ROOM_OWNER`), only while `waiting`. `maxPlayers` below the active count → `409 INVALID_PLAYER_LIMIT`. A successful edit resets every active player's `isReady` to false.
6. **Ready:** members only, only while `waiting`. `canStart = activeCount >= 2 && everyone isReady`.
7. **Leave:** sets `leftAt` and `isReady = false`. If the owner leaves, ownership goes to the active participant with the earliest `joinedAt`. If nobody is left, status becomes `closed` and `roomClosed: true`. While the room is `starting` or `racing`, leaving returns `409 ROOM_NOT_WAITING` until forfeits are defined in step 5.1c.
8. **Events:** every change calls an injected `RoomEventsPublisher` (`roomUpdated(room)`, `roomClosed(roomId)`). Ship a no-op implementation now; step 4.2 provides the real one. Expose `RoomsService.getRoomDto(roomId)` for reuse.

**Errors:** `INVALID_CONFIG` 400, `UNAUTHENTICATED` 401, `NOT_ROOM_OWNER` 403, `NOT_ROOM_PARTICIPANT` 403, `ROOM_NOT_FOUND` 404, `ROOM_FULL` 409, `ROOM_NOT_WAITING` 409, `INVALID_PLAYER_LIMIT` 409.

**Not built (not in the contract):** a public room list and in-app friend invitations (sharing the code replaces them).
**Verify:** e2e tests for every endpoint and error above, including rejoin, host transfer, last player leaving, and two simultaneous joins at capacity.
**README:** `src/rooms/README.md`.

#### Step 4.2 — WebSocket lobby gateway: presence and invites  · Notion: Backlog · 6h
**In plain words:** everyone in a room sees changes instantly. "Presence" is covered by the player list in `room:updated`; **invites are deferred** (the contract uses the room code instead).
- Plain WebSocket, not Socket.IO. Use `ws` with a small custom upgrade handler (`WebSocketServer({ noServer: true })`) because the path has a parameter: `/ws/rooms/:roomId` (match with `/^\/ws\/rooms\/(\d+)$/`).
- **Auth:** the access token in the query string, `?token=<access_token>` (browsers cannot set WebSocket headers). Close with code `4401` if missing/invalid and `4403` if the user is not an active member of that room. Never log the token.
- On connect, immediately send the current room as `room:updated`.
- Implement `RoomEventsPublisher` with it. Messages from server to client, exactly:
```json
{ "type": "room:updated", "room": { "...RoomDTO..." } }
{ "type": "match:starting", "roomId": 42, "matchId": 500 }
{ "type": "match:finished", "roomId": 42, "matchId": 500 }
{ "type": "room:closed", "roomId": 42 }
```
- The client sends nothing; ready, edit and leave stay on HTTP. Add ping/pong keep-alive and drop dead sockets. Closing a socket does **not** leave the room.
- **Verify:** an e2e test: two clients connect, one joins via HTTP, the other receives `room:updated`.
- **README:** `src/realtime/README.md` with every message, the close codes, and a browser example.

---

### Phase 5 — Matches
*Goal: start a race from a lobby, run it live, save the results, update ratings.*

#### Step 5.1a — Race engine: paragraph selection and start match  · Notion: Backlog (part 1 of 3) · ~3h
**In plain words:** pressing "Start" picks the text and creates the match.
| Method | Path | Success |
|---|---|---|
| POST | `/api/rooms/:roomId/start` | 200 `{ matchId, roomId, status: "starting", paragraph: { paragraphId, text }, maxTime, players: [{ id, name }] }` |
| GET | `/api/matches/:matchId` | 200 `{ matchId, roomId, status, paragraph: { paragraphId, text }, maxTime, startedAt, players: [{ id, name, avatarUrl }] }`; participants only |
**Start rules** (one transaction): caller is the owner (`NOT_ROOM_OWNER`); room is `waiting` with no unfinished match (`ROOM_NOT_WAITING`); at least 2 active players (`NOT_ENOUGH_PLAYERS`); all ready (`PLAYERS_NOT_READY`). Choose the text: `random` → a random `Paragraph` of the room's difficulty (`409 NO_PARAGRAPH_AVAILABLE` if none); `custom` → the room's text exactly. Save it in `Match.paragraphText`. Create the match (`starting`) and one `MatchParticipant` per active player; set the room to `starting` with `currentMatchId`. **Prevent double starts** with a conditional update (`WHERE status = 'WAITING'`, abort if zero rows changed). After commit, publish `match:starting`.
`GET /matches/:id` returns the stored text and **never** picks a new one.
- **README:** `src/matches/README.md`.

#### Step 5.1b — Race engine: match socket contract  · Notion: part 2 of 3 · ~2h
The agreed shared contracts are `docs/QUICK-RACE-API-CONTRACT.md` for queueing/pairing and `docs/MATCH-SOCKET-CONTRACT.md` for the race lifecycle. They use `sessionId` in JSON payloads and Socket.IO for match events.

#### Step 5.1c — Race engine: live progress over sockets  · Notion: part 3 of 3 · ~5h
- Implement the approved proposal. The server owns the clock and validates progress. When the race ends it calls `MatchesService.finalizeMatch` (step 5.2). Update step 4.1's interim "leaving mid-match" rule to match the approved forfeit behaviour.
- **README:** extend `src/realtime/README.md` with the match messages.

#### Step 5.2 — Persist MatchParticipant results and update Elo  · Notion: Backlog · 5h
**In plain words:** save who won and adjust ratings.
- **`GET /api/matches/:matchId/results`** → `{ matchId, roomId, status: "finished", winnerId, endedAt, results: [{ userId, username, wpm, accuracy, position, finishedAt }] }`; participants only. If the match is unfinished, return `409 MATCH_NOT_FINISHED` (not in the contract; note it as a Contract concern).
- **Internal `MatchesService.finalizeMatch(matchId, results)`** (not an HTTP endpoint): save wpm, accuracy, position and finishedAt; set `winnerId`; set `endedAt` and the match status to `finished` exactly once; set the room back to `waiting`, clear `currentMatchId`, and set every active player's `isReady = false` (so the same room can **replay**); after commit, publish `race:results` to the match room.
- **Elo:** implement standard two-player Elo as a pure function with unit tests. For ratings `R_A` and `R_B`, calculate `E_A = 1 / (1 + 10^((R_B - R_A) / 400))` and `E_B = 1 - E_A`. Use actual scores `S = 1` for a win, `0` for a loss, and `0.5` for a draw, then calculate `R_new = R_old + 32 * (S - E)`. Since ratings are integers, round one player's rating change and apply the opposite change to the other player to keep it zero-sum. Update Elo only for Quick Races (`Match.roomId === null`); room matches never change Elo. A player who does not finish or forfeits loses to a player who finishes. If neither player finishes, there is no winner and Elo is unchanged.
- **`GET /api/matches/:matchId/results`** returns final results to participants only; an unfinished match returns `409 MATCH_NOT_FINISHED`.
- **README:** extend `src/matches/README.md` (include the replay flow).

---

### Phase 6 — Admin
*Goal: the admin tools.*

#### Step 6.1 — Admin: ban/suspend player and manage paragraphs  · Notion: Backlog · 4h
| Method | Path | Notes |
|---|---|---|
| POST | `/api/admin/users/:id/suspend` | `{ until?, reason }`; revokes the refresh token |
| POST | `/api/admin/users/:id/unsuspend` | |
| POST | `/api/admin/users/:id/ban` | |
| DELETE | `/api/admin/users/:id` | delete a user |
| GET/POST/PATCH/DELETE | `/api/paragraphs` and `/api/paragraphs/:id` | ADMIN only; delete is refused if a match used it |
- An admin cannot suspend, ban or delete themselves or another admin.
- **README:** `src/admin/README.md` and `src/paragraphs/README.md`.

---

### Phase 7 — Hardening
*Goal: safe, tested, deployable.*

#### Step 7.1 — Validation pipes and rate limiting  · Notion: Backlog (1 of 3) · ~2h
- Validation pipes were set up in 0.4; audit every endpoint for missing DTOs. Add `@nestjs/throttler` (strict on signin/signup/refresh), Helmet, CORS from `CORS_ORIGIN`, and request-id logging.

#### Step 7.2 — Tests  · Notion: Backlog (2 of 3) · ~2h
- Coverage report; fill gaps on auth, friends, rooms, matches. Add a full end-to-end scenario: sign up two users → create room → join → ready → start → finish → results → replay.

#### Step 7.3 — Production Docker build  · Notion: Backlog (3 of 3) · ~2h
- Builds on step 0.5: add `docker-compose.prod.yml` using the `prod` target (no bind mounts, `restart: unless-stopped`, secrets only from the environment, a healthcheck on `/health`), confirm the image runs as a non-root user and contains no dev dependencies or `.env`, and check the image size is reasonable.
- Final root `README.md`: setup, scripts, env vars, architecture overview, and links to every module README.

---

## 6. Progress tracker (tick as you go)

**Phase 0 — Foundations**
- [x] 0.1 Init repo and NestJS project *(Done in Notion; verify only)*
- [x] 0.2 docker-compose with PostgreSQL and env files *(Done in Notion; verify only)*
- [x] 0.3 prisma init, PrismaModule and PrismaService *( in Notion)*
- [x] 0.4 App conventions *(added)*
- [x] 0.5 Containerize the backend *(added)*

**Phase 1 — Schema**
- [x] 1.1 Prisma models: User, Friendship + first migration
- [x] 1.2 Prisma models: Room, RoomParticipant, Paragraph, Match
- [x] 1.3 Prisma model: MatchParticipant *(also built the Tournament models; removed in 1.5)*
- [x] 1.4 Seed script
- [x] 1.5 Remove the Tournament models (cleanup) *(added)*

**Phase 2 — Auth**
- [x] 2.1 JWT issue/refresh and auth guard *(In review in Notion; verify, then complete)*
- [x] 2.2 Roles decorator and RolesGuard
- [x] 2.3 Google OAuth strategy and callback

**Phase 3 — Users & Social**
- [x] 3.1 Profile endpoints and avatar upload
- [x] 3.2 Friend requests: send, accept, decline, remove
- [x] 3.3 Match history and leaderboard endpoints

**Phase 4 — Rooms**
- [x] 4.1 Room REST: create, join, leave (RoomParticipant)
- [x] 4.2 WebSocket lobby gateway: presence and invites

**Phase 5 — Matches**
- [x] 5.1a Start match and paragraph selection
- [x] 5.1b Match/Quick Race contracts
- [x] 5.1c Live progress over sockets
- [x] 5.2 Persist MatchParticipant results and update Elo

**Phase 6 — Admin**
- [ ] 6.1 Admin: ban/suspend player and manage paragraphs

**Phase 7 — Hardening**
- [ ] 7.1 Validation pipes and rate limiting
- [ ] 7.2 Tests
- [ ] 7.3 Production Docker build

---

## 7. Open decisions (defaults used until the team answers)

| # | Question | Default |
|---|---|---|
| 1 | Room identified by `roomCode` as well as numeric `roomId` | Both: code only for joining |
| 2 | Which matches change Elo? | Quick Races only; room matches never change Elo |
| 3 | Custom paragraph length / `maxTime` range | 20–1000 chars, 15–300 s, env-configurable |
| 4 | Token transport | REST: Bearer header. WebSocket: `?token=` |
| 5 | Readiness after a room edit | Reset everyone to not ready |
| 6 | Host transfer order | Earliest `joinedAt` among active players |
| 7 | Rejoin after leaving | Allowed while `waiting`; goes to the back of the line |
| 8 | Join when already inside | Idempotent: return the room |
| 9 | Disconnect grace and forfeit | Proposed in step 5.1b |
| 10 | Google OAuth hand-off to the frontend | Redirect with tokens in the URL fragment |
| 11 | Error codes beyond the contract | `MATCH_NOT_FINISHED`, `NO_PARAGRAPH_AVAILABLE`, `ACCOUNT_SUSPENDED`, `VALIDATION_ERROR`, `CONFLICT`, `NOT_FOUND` |
| 12 | Friend invitations, public room list | Deferred (not in the contract) |
