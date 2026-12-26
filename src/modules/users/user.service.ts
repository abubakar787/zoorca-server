import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Filter } from "mongodb";

import { env } from "../../config/env.js";

import type {
  UpdateProfileInput,
  SellerBusinessInput,
  UserQueryInput,
  BanUserInput,
  SuspendSellerInput,
  PromoteSellerInput,
} from "./user.validation.js";

import { isSellerStatus } from "../../types/auth.js";
import type { UserRole } from "../../types/auth.js";

interface UserDocument {
  _id: ObjectId | string;
  name: string;
  email: string;
  image?: string | null;
  phone?: string | null;
  address?: string | null;
  role: UserRole;
  isBanned?: boolean;
  sellerStatus?: unknown;
  sellerSuspended?: boolean;
  businessName?: string;
  businessDescription?: string;
  createdAt: Date;
  updatedAt: Date;
}

const users = () =>
  mongoose.connection
    .getClient()
    .db(env.DB_NAME)
    .collection<UserDocument>("user");

// Support MongoDB and string IDs
const idCandidates = (id: string): (ObjectId | string)[] =>
  ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];

const userIdFilter = (id: string) => ({ _id: { $in: idCandidates(id) } });

// Safe user summary
const toUserSummary = (user: UserDocument) => ({
  id: user._id.toString(),
  name: user.name,
  email: user.email,
  role: user.role,
  isBanned: user.isBanned === true,
  sellerStatus: isSellerStatus(user.sellerStatus) ? user.sellerStatus : null,
  sellerSuspended: user.sellerSuspended === true,
  image: user.image ?? null,
  createdAt: user.createdAt,
});

// Safe profile response
const toProfile = (user: UserDocument) => ({
  ...toUserSummary(user),
  phone: user.phone ?? null,
  address: user.address ?? null,
  updatedAt: user.updatedAt,
});

// Get own profile
const getProfile = async (id: string) => {
  const user = await users().findOne(userIdFilter(id));

  return user ? toProfile(user) : null;
};

// Update own profile
const updateProfile = async (
  id: string,
  input: UpdateProfileInput
) => {
  const updated = await users().findOneAndUpdate(
    { ...userIdFilter(id), isBanned: { $ne: true } },
    {
      $set: {
        ...input,
        updatedAt: new Date(),
      },
    },
    {
      returnDocument: "after",
      includeResultMetadata: false,
    }
  );

  return updated ? toProfile(updated) : null;
};

// Approved seller scope is checked on the database write itself.
const activeSellerFilter = (id: string): Filter<UserDocument> => ({
  ...userIdFilter(id), role: "seller", sellerStatus: "approved",
  sellerSuspended: { $ne: true }, isBanned: { $ne: true },
});
const businessView = (u: UserDocument) => ({
  businessName: u.businessName ?? "",
  businessDescription: u.businessDescription ?? "",
});
const getSellerBusiness = async (id: string) => {
  const user = await users().findOne(activeSellerFilter(id), { projection: { businessName: 1, businessDescription: 1 } });
  return user ? businessView(user) : null;
};
const updateSellerBusiness = async (id: string, input: SellerBusinessInput) => {
  // Explicit field assignment: no user ID, role, status or approval flag may be supplied.
  const user = await users().findOneAndUpdate(activeSellerFilter(id), {
    $set: { businessName: input.businessName, businessDescription: input.businessDescription, updatedAt: new Date() },
  }, { returnDocument: "after", includeResultMetadata: false, projection: {businessName:1,businessDescription:1} });
  return user ? businessView(user) : null;
};

// Escape special regex characters
const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Admin: get users with search and pagination
const getAllUsers = async (query: UserQueryInput) => {
  const { search, role, status, sellerStatus, page, limit } = query;

  const filter: Filter<UserDocument> = {};

  if (role) {
    filter.role = role;
  }

  if (status) {
    filter.isBanned = status === "banned" ? true : { $ne: true };
  }

  if (sellerStatus) {
    filter.sellerStatus = sellerStatus;
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");

    filter.$or = [
      { name: regex },
      { email: regex },
    ];
  }

  const skip = (page - 1) * limit;

  const [result, total] = await Promise.all([
    users()
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),

    users().countDocuments(filter),
  ]);

  return {
    data: result.map(toUserSummary),
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

// Account state updates and append-only audit events commit together.
// Admin accounts cannot be targets (stronger than self/last-admin protection).
type StatusResult =
  | { kind: "ok"; data: ReturnType<typeof toProfile>; changed: boolean }
  | { kind: "notFound" }
  | { kind: "forbidden" };

type AccountChange =
  | { field: "isBanned"; value: boolean; reason: string }
  | { field: "sellerSuspended"; value: boolean; reason: string };

const changeAccountState = async (
  actorId: string,
  targetId: string,
  change: AccountChange
): Promise<StatusResult> => {
  const client = mongoose.connection.getClient();
  const db = client.db(env.DB_NAME);
  const userCollection = db.collection<UserDocument>("user");
  const sessionCollection = db.collection<{ userId: ObjectId | string }>("session");
  const auditEvents = db.collection("auditEvents");

  const correlationId = randomUUID();

  return client.withSession((session) =>
    session.withTransaction(async (): Promise<StatusResult> => {
      // Authorization recheck inside the transaction.
      const actor = await userCollection.findOne(
        { ...userIdFilter(actorId), role: "admin", isBanned: { $ne: true } },
        { session }
      );
      if (!actor) return { kind: "forbidden" };

      const target = await userCollection.findOne(userIdFilter(targetId), { session });
      if (!target) return { kind: "notFound" };

      if (target.role !== "buyer" && target.role !== "seller") return { kind: "forbidden" };
      if (change.field === "sellerSuspended" && target.role !== "seller") {
        return { kind: "notFound" };
      }

      const previous = target[change.field] === true;
      if (previous === change.value) {
        // Idempotent requests do not create duplicate audit events.
        return { kind: "ok", data: toProfile(target), changed: false };
      }

      const now = new Date();
      const updates: Partial<UserDocument> = {
        [change.field]: change.value,
        updatedAt: now,
      };
      const updated = await userCollection.findOneAndUpdate(
        { _id: target._id, role: target.role },
        { $set: updates },
        { session, returnDocument: "after", includeResultMetadata: false }
      );
      if (!updated) throw new Error("Account state update failed");

      // Both transitions revoke sessions, including any acquired during the ban.
      // Unban requires a fresh sign-in; it does not resurrect old access.
      let revokedSessions = 0;
      if (change.field === "isBanned") {
        const revoked = await sessionCollection.deleteMany(
          { userId: { $in: idCandidates(target._id.toString()) } },
          { session }
        );
        revokedSessions = revoked.deletedCount;
      }

      const action = change.field === "isBanned"
        ? (change.value ? "user.ban" : "user.unban")
        : (change.value ? "seller.suspend" : "seller.restore");

      await auditEvents.insertOne({
        actor: { id: actor._id.toString(), role: "admin" },
        action,
        resource: { type: "user", id: target._id.toString() },
        reason: change.reason,
        correlationId,
        metadata: { field: change.field, previous, next: change.value, revokedSessions },
        timestamp: now,
      }, { session });

      return { kind: "ok", data: toProfile(updated), changed: true };
    }, { readPreference: "primary", writeConcern: { w: "majority" } })
  );
};

const setBan = (actorId: string, targetId: string, input: BanUserInput) =>
  changeAccountState(actorId, targetId, {
    field: "isBanned", value: input.isBanned, reason: input.reason,
  });

const setSellerSuspension = (actorId: string, targetId: string, input: SuspendSellerInput) =>
  changeAccountState(actorId, targetId, {
    field: "sellerSuspended", value: input.sellerSuspended, reason: input.reason,
  });

// An administrator can enroll an existing buyer in the pending seller role.
// Approval remains bound to the existing private verification application.
const promoteSeller = async (actorId: string, targetId: string, input: PromoteSellerInput): Promise<StatusResult> => {
  const client = mongoose.connection.getClient();
  const db = client.db(env.DB_NAME);
  const accounts = db.collection<UserDocument>("user");
  return client.withSession(session => session.withTransaction(async (): Promise<StatusResult> => {
    const admin = await accounts.findOne({ ...userIdFilter(actorId), role: "admin", isBanned: { $ne: true } }, { session });
    if (!admin) return { kind: "forbidden" };
    const target = await accounts.findOne(userIdFilter(targetId), { session });
    if (!target) return { kind: "notFound" };
    if (target.isBanned || target.sellerSuspended || target.role === "admin") return { kind: "forbidden" };
    if (target.role === "seller") return { kind: "ok", data: toProfile(target), changed: false };
    if (target.role !== "buyer") return { kind: "forbidden" };
    const now = new Date();
    const updated = await accounts.findOneAndUpdate(
      { _id: target._id, role: "buyer", isBanned: { $ne: true }, sellerSuspended: { $ne: true } },
      { $set: { role: "seller", sellerStatus: "pending", updatedAt: now } },
      { session, returnDocument: "after", includeResultMetadata: false }
    );
    if (!updated) return { kind: "forbidden" };
    const userId = target._id.toString();
    const revoked = await db.collection<{ userId: ObjectId | string }>("session").deleteMany(
      { userId: { $in: idCandidates(userId) } }, { session }
    );
    const correlationId = randomUUID();
    await db.collection("auditEvents").insertOne({
      actor: { id: admin._id.toString(), role: "admin" }, action: "user.promoteSellerPending",
      resource: { type: "user", id: userId }, reason: input.reason, correlationId, timestamp: now,
      metadata: { previousRole: "buyer", nextRole: "seller", nextSellerStatus: "pending", revokedSessions: revoked.deletedCount },
    }, { session });
    await db.collection("notifications").insertOne({
      userId, type: "seller_application", title: "Seller verification available",
      message: "An administrator enabled your pending seller role. Sign in again and complete your verification application before selling.",
      resourceType: "user", resourceId: userId, readAt: null, createdAt: now,
      dedupeKey: "seller-invite:" + correlationId,
    }, { session });
    return { kind: "ok", data: toProfile(updated), changed: true };
  }, { readPreference: "primary", writeConcern: { w: "majority" } }));
};

export const UserService = {
  promoteSeller,
  getProfile,
  getSellerBusiness,
  updateSellerBusiness,
  setBan,
  setSellerSuspension,
  updateProfile,
  getAllUsers,
};