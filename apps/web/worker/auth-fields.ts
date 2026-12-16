export const userFields = {
  role: { type: "string", required: false, input: false, returned: false },
  banned: { type: "boolean", required: false, input: false, defaultValue: false },
  banReason: { type: "string", required: false, input: false, returned: false },
  banExpires: { type: "date", required: false, input: false },
} as const;

export const sessionFields = {
  impersonatedBy: { type: "string", required: false, input: false },
} as const;

export type Suspension = { banned?: boolean | null; banExpires?: Date | null };

export function isSuspended(user: Suspension) {
  return user.banned === true && !(user.banExpires && user.banExpires.getTime() <= Date.now());
}
