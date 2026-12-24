import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import type { Filter } from "mongodb";
import { env } from "../../config/env.js";
import { getStorageProvider } from "../../integrations/storage/storage.provider.js";
import type { UserRole } from "../../types/auth.js";
import { canApply } from "./seller-application.guard.js";
import type {
  SubmitApplicationInput, ReviewApplicationInput, ListApplicationsInput,
} from "./seller-application.validation.js";

type ApplicationStatus = "pending" | "approved" | "rejected";

interface ApplicantUser {
  _id: ObjectId | string;
  name: string;
  email: string;
  role: UserRole;
  sellerStatus?: unknown;
  sellerSuspended?: boolean;
  isBanned?: boolean;
  businessName?: string;
  businessDescription?: string;
  updatedAt: Date;
}

interface VerificationMedia {
  _id: ObjectId;
  ownerId: string;
  purpose: string;
  provider: string;
  key: string;
  visibility: string;
  status: string;
}

interface SellerApplication {
  _id: ObjectId;
  userId: string;
  applicantName: string;
  applicantEmail: string;
  businessName: string;
  description: string;
  verificationMediaId: ObjectId;
  verificationDocumentKey: string;
  verificationProvider: string;
  status: ApplicationStatus;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  rejectionReason: string | null;
  reviewReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class ApplicationError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "ApplicationError";
  }
}

const client = () => mongoose.connection.getClient();
const db = () => client().db(env.DB_NAME);
const apps = () => db().collection<SellerApplication>("sellerApplications");
const users = () => db().collection<ApplicantUser>("user");
const media = () => db().collection<VerificationMedia>("media");
const idCandidates = (id: string): (ObjectId | string)[] =>
  ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];
const userFilter = (id: string) => ({ _id: { $in: idCandidates(id) } });

// Initialize once per process, before transactions. MongoDB enforces uniqueness,
// including concurrent requests across backend instances. Failure is fail-closed.
let indexPromise: Promise<void> | undefined;
export const ensureSellerApplicationIndexes = async () => {
  if (!indexPromise) {
    indexPromise = (async () => {
      await apps().createIndex({ userId: 1 }, {
        name: "one_pending_application_per_user",
        unique: true,
        partialFilterExpression: { status: "pending" },
      });
      await apps().createIndex({ verificationMediaId: 1 }, {
        name: "unique_verification_media", unique: true,
      });
      await apps().createIndex({ userId: 1, createdAt: -1, _id: -1 }, {
        name: "application_owner_history",
      });
      await apps().createIndex({ status: 1, createdAt: -1, _id: -1 }, {
        name: "application_status_history",
      });
      await media().createIndex({ ownerId: 1, purpose: 1 }, { name: "media_owner_purpose" });
      await db().collection("notifications").createIndex({ dedupeKey: 1 }, {
        name: "notification_dedupe", unique: true,
        partialFilterExpression: { dedupeKey: { $type: "string" } },
      });
    })();
  }
  try {
    await indexPromise;
  } catch (error) {
    indexPromise = undefined;
    throw error;
  }
};

const safeApplication = (app: SellerApplication) => ({
  id: app._id.toHexString(),
  userId: app.userId,
  applicantName: app.applicantName,
  applicantEmail: app.applicantEmail,
  businessName: app.businessName,
  description: app.description,
  status: app.status,
  hasVerificationDocument: true,
  reviewedAt: app.reviewedAt,
  rejectionReason: app.rejectionReason,
  createdAt: app.createdAt,
  updatedAt: app.updatedAt,
});

const transactionOptions = {
  readPreference: "primary" as const,
  writeConcern: { w: "majority" as const },
};

const validMedia = (file: VerificationMedia | null, userId: string): file is VerificationMedia =>
  !!file && file.ownerId === userId &&
  file.purpose === "verification" && file.visibility === "private" &&
  file.status === "ready" && /^verification\/[a-f0-9]{24}\.webp$/.test(file.key);

const submit = async (actorId: string, input: SubmitApplicationInput) => {
  await ensureSellerApplicationIndexes();
  const applicationId = new ObjectId();
  const correlationId = randomUUID();
  const mediaId = new ObjectId(input.verificationMediaId);
  try {
    return await client().withSession((session) =>
      session.withTransaction(async () => {
        const user = await users().findOne(userFilter(actorId), { session });
        if (!user || !canApply(user)) throw new ApplicationError(403, "Account is not eligible to apply");
        // Canonical Better Auth user id, not a value supplied in the request.
        const userId = user._id.toString();
        const existing = await apps().findOne({ userId, status: "pending" }, { session });
        if (existing) throw new ApplicationError(409, "A pending application already exists");
        const file = await media().findOne({
          _id: mediaId, ownerId: userId, purpose: "verification",
          visibility: "private", status: "ready",
        }, { session });
        if (!validMedia(file, userId)) throw new ApplicationError(400, "Invalid verification document");
        if (await apps().findOne({ verificationMediaId: mediaId }, { session })) {
          throw new ApplicationError(409, "Use a new verification document for this application");
        }
        const now = new Date();
        const app: SellerApplication = {
          _id: applicationId, userId, applicantName: user.name, applicantEmail: user.email,
          businessName: input.businessName, description: input.description,
          verificationMediaId: mediaId, verificationDocumentKey: file.key,
          verificationProvider: file.provider,
          status: "pending", reviewedBy: null, reviewedAt: null,
          rejectionReason: null, reviewReason: null, createdAt: now, updatedAt: now,
        };
        await apps().insertOne(app, { session });
        // Buyers keep buyer privileges while waiting. Pending seller accounts also
        // keep their existing role, with their seller operations blocked by the guard.
        const matched = await users().updateOne(
          { _id: user._id, role: user.role, isBanned: { $ne: true }, sellerSuspended: { $ne: true } },
          { $set: { sellerStatus: "pending", updatedAt: now } },
          { session }
        );
        if (matched.matchedCount !== 1) throw new ApplicationError(409, "Applicant state changed");
        await db().collection("auditEvents").insertOne({
          actor: { id: userId, role: user.role }, action: "seller.application.submit",
          resource: { type: "sellerApplication", id: applicationId.toHexString() },
          correlationId, timestamp: now,
          metadata: { next: "pending" },
        }, { session });
        return safeApplication(app);
      }, transactionOptions)
    );
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      throw new ApplicationError(409, "Pending application or verification document already exists");
    }
    throw error;
  }
};

const getMine = async (actorId: string) => {
  const latest = await apps().findOne({ userId: actorId }, {
    sort: { createdAt: -1, _id: -1 },
  });
  return latest ? safeApplication(latest) : null;
};

const list = async ({ status, search, page, limit }: ListApplicationsInput) => {
  await ensureSellerApplicationIndexes();
  const filter: Filter<SellerApplication> = {};
  if (status) filter.status = status;
  if (search) {
    const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ businessName: regex }, { applicantName: regex }, { applicantEmail: regex }];
  }
  const [result, total] = await Promise.all([
    apps().find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
    apps().countDocuments(filter),
  ]);
  return { data: result.map(safeApplication), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

const getById = async (id: string) => {
  const app = await apps().findOne({ _id: new ObjectId(id) });
  if (!app) throw new ApplicationError(404, "Seller application not found");
  return safeApplication(app);
};

// The controller fixes reviewer vs owner context. No arbitrary object key is
// accepted from a client. Signed URLs never enter the database, audit or logs.
const getDocumentUrl = async (actorId: string, applicationId: string, reviewer: boolean) => {
  const actor = await users().findOne({ ...userFilter(actorId), isBanned: { $ne: true } });
  if (!actor || (reviewer && actor.role !== "admin")) throw new ApplicationError(403, "Access forbidden");
  const app = await apps().findOne({
    _id: new ObjectId(applicationId),
    ...(reviewer ? {} : { userId: actor._id.toString() }),
  });
  if (!app) throw new ApplicationError(404, "Seller application not found");
  const file = await media().findOne({ _id: app.verificationMediaId });
  if (!validMedia(file, app.userId) || file.key !== app.verificationDocumentKey ||
      file.provider !== app.verificationProvider) {
    throw new ApplicationError(404, "Verification document unavailable");
  }
  const storage = getStorageProvider();
  if (storage.name !== file.provider) throw new ApplicationError(503, "Verification storage unavailable");
  if (!await storage.exists({ key: file.key, visibility: "private" })) {
    throw new ApplicationError(404, "Verification document unavailable");
  }
  return { url: await storage.getPrivateDownloadUrl(file.key, 120), expiresInSeconds: 120 };
};

const review = async (actorId: string, id: string, input: ReviewApplicationInput) => {
  await ensureSellerApplicationIndexes();
  const applicationId = new ObjectId(id);
  const correlationId = randomUUID();

  // Verify the actual private object is present before approval, outside the
  // transaction. Review rechecks metadata in the transaction. No public delete
  // endpoint may remove these referenced objects.
  if (input.decision === "approved") {
    const admin = await users().findOne({
      ...userFilter(actorId), role: "admin", isBanned: { $ne: true },
    });
    if (!admin) throw new ApplicationError(403, "Access forbidden");
    const pending = await apps().findOne({ _id: applicationId, status: "pending" });
    if (pending) {
      const file = await media().findOne({ _id: pending.verificationMediaId });
      if (!validMedia(file, pending.userId) || file.key !== pending.verificationDocumentKey ||
          file.provider !== pending.verificationProvider) {
        throw new ApplicationError(409, "Verification document unavailable");
      }
      const storage = getStorageProvider();
      if (storage.name !== file.provider ||
          !await storage.exists({ key: file.key, visibility: "private" })) {
        throw new ApplicationError(409, "Verification document unavailable");
      }
    }
  }

  return client().withSession((session) =>
    session.withTransaction(async () => {
      const admin = await users().findOne({
        ...userFilter(actorId), role: "admin", isBanned: { $ne: true },
      }, { session });
      if (!admin) throw new ApplicationError(403, "Access forbidden");
      const app = await apps().findOne({ _id: applicationId }, { session });
      if (!app) throw new ApplicationError(404, "Seller application not found");

      if (app.status !== "pending") {
        if (app.status === input.decision && app.reviewReason === input.reason) {
          return { data: safeApplication(app), changed: false };
        }
        throw new ApplicationError(409, "Application was already reviewed");
      }
      const applicant = await users().findOne(userFilter(app.userId), { session });
      if (!applicant || !canApply(applicant) || applicant.sellerStatus !== "pending") {
        throw new ApplicationError(409, "Applicant is no longer eligible for review");
      }
      // Approval requires a current private media record. An admin must review
      // the actual signed document independently; the code cannot verify identity.
      if (input.decision === "approved") {
        const file = await media().findOne({ _id: app.verificationMediaId }, { session });
        if (!validMedia(file, app.userId) || file.key !== app.verificationDocumentKey ||
            file.provider !== app.verificationProvider) {
          throw new ApplicationError(409, "Verification document unavailable");
        }
      }
      const now = new Date();
      const role: UserRole = input.decision === "approved" ? "seller" : "buyer";
      const patch = {
        role, sellerStatus: input.decision, sellerSuspended: false, updatedAt: now,
        ...(input.decision === "approved" ? {
          businessName: app.businessName, businessDescription: app.description,
        } : {}),
      };
      const updatedUser = await users().updateOne({
        _id: applicant._id, role: applicant.role, sellerStatus: "pending",
        isBanned: { $ne: true }, sellerSuspended: { $ne: true },
      }, { $set: patch }, { session });
      if (updatedUser.matchedCount !== 1) throw new ApplicationError(409, "Applicant state changed");
      const reviewed = await apps().findOneAndUpdate({ _id: applicationId, status: "pending" }, {
        $set: {
          status: input.decision, reviewedBy: admin._id.toString(), reviewedAt: now,
          reviewReason: input.reason,
          rejectionReason: input.decision === "rejected" ? input.reason : null,
          updatedAt: now,
        },
      }, { session, returnDocument: "after", includeResultMetadata: false });
      if (!reviewed) throw new ApplicationError(409, "Application changed during review");

      // Never let a JWT from a pre-review session inherit a newly elevated role.
      const revoked = await db().collection<{ userId: ObjectId | string }>("session").deleteMany(
        { userId: { $in: idCandidates(app.userId) } }, { session }
      );
      await db().collection("auditEvents").insertOne({
        actor: { id: admin._id.toString(), role: "admin" },
        action: `seller.application.${input.decision}`,
        resource: { type: "sellerApplication", id: applicationId.toHexString() },
        reason: input.reason, correlationId, timestamp: now,
        metadata: { previous: "pending", next: input.decision, previousRole: applicant.role, nextRole: role, revokedSessions: revoked.deletedCount },
      }, { session });
      await db().collection("notifications").insertOne({
        userId: app.userId,
        type: "seller_application",
        title: input.decision === "approved" ? "Seller application approved" : "Seller application rejected",
        message: input.decision === "approved"
          ? "Your seller application was approved. Please sign in again to access seller features."
          : "Your seller application was rejected. Review your application status before reapplying.",
        resourceType: "sellerApplication", resourceId: applicationId.toHexString(),
        readAt: null, dedupeKey: `seller-application:${id}:${input.decision}`, createdAt: now,
      }, { session });
      return { data: safeApplication(reviewed), changed: true };
    }, transactionOptions)
  );
};

export const SellerApplicationService = { submit, getMine, list, getById, getDocumentUrl, review };
