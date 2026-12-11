import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
    },
    password: {
      type: String,
      required() { return this.isEmailVerified; },
    },
    sessionVersion: {
      type: Number,
      default: 0,
    },
    googleSubject: { type: String, select: false },
    provisionalGoogleSubject: { type: String, select: false },
    passwordResetTokenHash: { type: String, select: false },
    passwordResetExpiresAt: { type: Date, select: false },
    passwordResetRequestedAt: { type: Date, select: false },
    passwordResetLinks: {
      type: [{ _id: false, hash: String, requestedAt: Date, expiresAt: Date }],
      default: undefined,
      select: false,
    },
    upiId: {
      type: String,
      default: "",
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    emailVerificationToken: {
      type: String,
      default: null,
    },
    emailVerificationExpires: {
      type: Date,
      default: null,
    },
    emailVerificationRequestedAt: { type: Date, select: false },
  },
  { timestamps: true },
);

userSchema.index({ passwordResetTokenHash: 1 }, { sparse: true });
userSchema.index({ "passwordResetLinks.hash": 1 }, { sparse: true });
userSchema.index({ googleSubject: 1 }, { unique: true, sparse: true });

export default mongoose.model("User", userSchema);
