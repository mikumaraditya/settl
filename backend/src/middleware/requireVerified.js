export const verificationRequired = {
  code: "EMAIL_VERIFICATION_REQUIRED",
  message: "Verify your email in Profile before using shared features. This protects your identity and other group members.",
};

export function canExploreGroup(req, group) {
  const id = req.user.id;
  const identifier = value => String(value?._id ?? value);
  return req.sessionAccount.isEmailVerified === true || (
    group.privateUntilVerified === true && identifier(group.owner ?? group.createdBy) === id &&
    group.members.length === 1 && identifier(group.members[0].user) === id
  );
}

const requireVerified = (req, res, next) => {
  if (!req.sessionAccount?.isEmailVerified) {
    return res.status(403).json(verificationRequired);
  }
  next();
};

export default requireVerified;
