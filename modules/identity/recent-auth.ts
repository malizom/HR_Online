/**
 * P10 (doc 06 S11): full identity, tax and banking numbers are shown only shortly after the person has signed in.
 * Kept apart from actor.ts so that domain modules can use it without loading the sign-in library.
 */
import { UserError } from "@/lib/storage";
import type { Ctx } from "./actor";

export const RECENT_AUTH_MINUTES = 15;
export class ReauthRequired extends UserError {
  readonly code = "reauth";
  constructor() { super("For your security, sign in again to see full identity, tax and banking numbers.", 403); }
}
/** RECENT_AUTH_SECONDS_FOR_TESTS shortens the window outside production, so the flow can be checked in a browser. */
const windowMs = () => {
  const override = Number(process.env.RECENT_AUTH_SECONDS_FOR_TESTS);
  return override > 0 && process.env.NODE_ENV !== "production" ? override * 1000 : RECENT_AUTH_MINUTES * 60_000;
};
export function needRecentAuth(ctx: Ctx) {
  if (!ctx.authAt || Date.now() - ctx.authAt > windowMs()) throw new ReauthRequired();
}
