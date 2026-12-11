-- This is an empty migration.
CREATE UNIQUE INDEX "unique_pending_room_invites"
ON "Notification" ("roomId", "recipientId")
WHERE "type" = 'ROOM_INVITE'
AND "status" = 'PENDING';