import { InvalidInputError } from "../lib/context";

export const SINGLE_ORGANIZATION = {
  id: "default",
  name: "Default",
  api_available: true,
} as const;

export function validateTeamId(teamId?: string | null): void {
  if (teamId && teamId !== SINGLE_ORGANIZATION.id) {
    throw new InvalidInputError(`team_id must be ${SINGLE_ORGANIZATION.id}.`);
  }
}
