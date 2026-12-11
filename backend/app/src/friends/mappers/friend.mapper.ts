import type { FriendshipStatus } from '../../generated/prisma/client.js';

export type UserSummaryRecord = {
  id: number;
  username: string;
  eloRating: number;
  avatarUrl: string | null;
};

export type UserSummary = {
  userId: number;
  username: string;
  eloRating: number;
  avatarUrl: string | null;
};

export type RequestRecord = {
  id: number;
  requesterId: number;
  addresseeId: number;
  createdAt: Date;
  requester: UserSummaryRecord;
  addressee: UserSummaryRecord;
};

export type RelationshipRecord = {
  id?: number;
  requesterId: number;
  addresseeId: number;
  status: FriendshipStatus;
};

export type RelationshipState =
  | 'none'
  | 'friends'
  | 'outgoing_pending'
  | 'incoming_pending';

export function toUserSummary(user: UserSummaryRecord): UserSummary {
  return {
    userId: user.id,
    username: user.username,
    eloRating: user.eloRating,
    avatarUrl: user.avatarUrl || null,
  };
}

export function toFriendRequestItem(
  request: RequestRecord,
  direction: 'incoming' | 'outgoing',
) {
  return direction === 'incoming'
    ? {
        requestId: request.id,
        sender: toUserSummary(request.requester),
        createdAt: request.createdAt,
      }
    : {
        requestId: request.id,
        receiver: toUserSummary(request.addressee),
        createdAt: request.createdAt,
      };
}

export function toRelationshipState(
  callerId: number,
  otherUserId: number,
  relationships: RelationshipRecord[],
): RelationshipState {
  const relationship = relationships.find(
    (item) =>
      (item.requesterId === callerId && item.addresseeId === otherUserId) ||
      (item.requesterId === otherUserId && item.addresseeId === callerId),
  );

  if (!relationship) return 'none';
  if (relationship.status === 'ACCEPTED') return 'friends';
  if (relationship.status !== 'PENDING') return 'none';

  return relationship.requesterId === callerId
    ? 'outgoing_pending'
    : 'incoming_pending';
}
