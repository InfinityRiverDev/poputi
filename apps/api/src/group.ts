import type { FastifyInstance } from 'fastify';
import type { Document } from 'mongodb';
import { z } from 'zod';
import { ApiError, type ApiContext } from './app.js';
import { randomToken, tokenHash } from './security.js';

const id = z.string().uuid();
const params = z.toJSONSchema(z.object({ id }).strict(), { target: 'draft-7' });
const invitationBody = z.object({ participantEmail: z.string().trim().email().max(254).toLowerCase() }).strict();
const joinBody = z.object({ token: z.string().min(20).max(200) }).strict();
const maxParticipants = 20;
const invitationLifetime = 24 * 60 * 60 * 1000;

type Invitation = { tokenHash: string; expiresAt: Date };
type Group = Document & {
  userId: string;
  groupMembers?: Record<string, { joinedAt: Date }>;
  groupInvitations?: Record<string, Invitation>;
  groupApprovals?: Record<string, { version: number }>;
};

export function tripParticipantIds(trip: Pick<Group, 'userId' | 'groupMembers'>): string[] {
  return [String(trip.userId), ...Object.keys(trip.groupMembers ?? {})];
}

function invitationKey(email: string): string {
  return tokenHash(email.trim().toLowerCase());
}

export function registerGroupRoutes(app: FastifyInstance, context: ApiContext, unlocked: Record<string, unknown>) {
  const { db, requireUser, findTrip, mutationSchema } = context;
  const trips = db.collection<any>('trips');
  const users = db.collection<any>('users');
  const openGroup = { ...unlocked, stage: { $in: ['draft', 'ready', 'agreed'] }, generationStatus: { $nin: ['queued', 'running'] } };
  const schema = (body?: z.ZodType) => ({ ...mutationSchema(body), params, tags: ['Group'] });
  const blocked = () => new ApiError(409, 'GROUP_UPDATE_CONFLICT', 'Поездка изменилась или сейчас заблокирована');
  const invalidInvitation = () => new ApiError(404, 'INVITATION_NOT_FOUND', 'Приглашение недоступно');

  async function groupDetails(trip: Group, currentUserId: string) {
    const participantIds = tripParticipantIds(trip);
    const accounts = await users.find({ _id: { $in: participantIds }, agencyId: trip.agencyId }).toArray();
    const names = new Map(accounts.map(account => [String(account._id), account.name]));
    return {
      id: trip._id,
      version: trip.version,
      ownerId: trip.userId,
      currentUserId,
      participantIds,
      members: participantIds.map(participantId => ({ participantId, name: names.get(participantId) ?? 'Участник' })),
      quote: trip.quoteStatus === 'catalog' && trip.catalogQuote?.version === trip.version ? trip.catalogQuote : null,
      approvals: participantIds.filter(participantId => trip.groupApprovals?.[participantId]?.version === trip.version)
        .map(participantId => ({ participantId, version: trip.version })),
      order: trip.groupOrder ?? null,
      paymentSummary: trip.groupPaymentSummary ?? null,
    };
  }

  app.post('/api/trips/:id/invitations', {
    schema: schema(invitationBody),
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async req => {
    const { participantEmail } = invitationBody.parse(req.body);
    const trip = await findTrip(req, (req.params as { id: string }).id) as Group;
    const target = await users.findOne({ agencyId: trip.agencyId, email: participantEmail });
    const members = tripParticipantIds(trip);
    if (target && members.includes(String(target._id))) {
      throw new ApiError(409, 'ALREADY_MEMBER', 'Этот пользователь уже в поездке');
    }

    const key = invitationKey(participantEmail);
    const invitations = trip.groupInvitations ?? {};
    const now = new Date();
    const current = invitations[key];
    const active = Object.values(invitations).filter(invitation => invitation.expiresAt > now).length;
    const expired = Object.keys(invitations).filter(value => value !== key && invitations[value].expiresAt <= now);
    if (members.length >= maxParticipants || (!(current && current.expiresAt > now) && active >= maxParticipants)) {
      throw new ApiError(409, 'GROUP_LIMIT', 'Достигнут лимит участников или приглашений');
    }

    const token = randomToken();
    const expiresAt = new Date(now.getTime() + invitationLifetime);
    const result = await trips.updateOne({
      _id: trip._id, agencyId: trip.agencyId, userId: trip.userId, version: trip.version,
      groupInvitationRevision: { $in: [trip.groupInvitationRevision ?? null] },
      ...openGroup,
    }, {
      $set: { ['groupInvitations.' + key]: { tokenHash: tokenHash(token), expiresAt } },
      ...(expired.length ? { $unset: Object.fromEntries(expired.map(value => ['groupInvitations.' + value, ''])) } : {}),
      $inc: { groupInvitationRevision: 1 },
    });
    if (!result.modifiedCount) throw blocked();
    return { tripId: trip._id, token, expiresAt: expiresAt.toISOString() };
  });

  app.post('/api/trips/:id/invitations/revoke', { schema: schema(invitationBody) }, async req => {
    const { participantEmail } = invitationBody.parse(req.body);
    const trip = await findTrip(req, (req.params as { id: string }).id);
    const key = invitationKey(participantEmail);
    await trips.updateOne({
      _id: trip._id, agencyId: trip.agencyId, userId: trip.userId,
    }, {
      $unset: { ['groupInvitations.' + key]: '' },
      $inc: { groupInvitationRevision: 1 },
    });
    return { ok: true };
  });

  app.post('/api/trips/:id/members/join', {
    schema: schema(joinBody),
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async req => {
    const { token } = joinBody.parse(req.body);
    const user = await requireUser(req);
    const participantId = id.parse(user._id);
    const tripId = (req.params as { id: string }).id;
    const invitationPath = 'groupInvitations.' + invitationKey(user.email);
    const constraint = {
      _id: tripId, agencyId: user.agencyId, [invitationPath + '.tokenHash']: tokenHash(token),
      [invitationPath + '.expiresAt']: { $gt: new Date() },
    };
    const trip = await trips.findOne(constraint) as Group | null;
    if (!trip) throw invalidInvitation();
    const members = tripParticipantIds(trip);
    if (members.length >= maxParticipants) throw new ApiError(409, 'GROUP_LIMIT', 'Достигнут лимит участников');

    const updated = await trips.findOneAndUpdate({
      ...constraint, [invitationPath + '.expiresAt']: { $gt: new Date() }, version: trip.version, ...openGroup,
    }, {
      $set: {
        ['groupMembers.' + participantId]: { joinedAt: new Date() },
        people: members.length + 1,
        stage: trip.itinerary?.length ? 'ready' : 'draft',
        approvedVersion: null, payment: null, catalogQuote: null, quoteStatus: 'estimate',
        updatedAt: new Date(),
      },
      $unset: { [invitationPath]: '', groupApprovals: '', groupOrder: '', groupPaymentSummary: '' },
      $inc: { version: 1, groupInvitationRevision: 1 },
    }, { returnDocument: 'after' }) as Group | null;
    if (!updated) throw blocked();
    return { group: await groupDetails(updated, participantId) };
  });

  app.get('/api/trips/:id/group', { schema: schema() }, async req => {
    const user = await requireUser(req);
    const tripId = (req.params as { id: string }).id;
    const trip = await trips.findOne({ _id: tripId, agencyId: user.agencyId }) as Group | null;
    const participantId = String(user._id);
    if (!trip || !tripParticipantIds(trip).includes(participantId)) {
      throw new ApiError(404, 'NOT_FOUND', 'Поездка не найдена');
    }
    return { group: await groupDetails(trip, participantId) };
  });
}
