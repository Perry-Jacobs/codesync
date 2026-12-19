import type { Role } from "@/lib/ws-protocol";
import { WsError } from "../errors";

/** Assignable roles for host actions; a missing payload defaults to VIEWER. */
export function assignedRole(
  payload: Record<string, unknown> | undefined,
): Role {
  const value = payload?.role;
  if (value === undefined || value === null) return "VIEWER";
  if (value === "CO_HOST" || value === "EDITOR" || value === "VIEWER") {
    return value;
  }
  throw new WsError("INVALID_MESSAGE", "Invalid role");
}
