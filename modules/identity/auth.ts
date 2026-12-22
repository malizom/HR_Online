/**
 * Sign-in (doc 01 §7, ADR-04). Each firm signs in with its OWN Entra app; the provider is built per request
 * from the firm resolved by host. A person may sign in only if an active people row with that email exists
 * in that firm. Roles come from the portal, never from Entra.
 */
import NextAuth, { type NextAuthConfig } from "next-auth";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";
import Credentials from "next-auth/providers/credentials";
import { headers } from "next/headers";
import { and, eq, isNull } from "drizzle-orm";
import { platformDb, schema, withFirm } from "@/lib/db";
import { firmByHost, type Firm } from "@/lib/tenancy";
import { getSecret } from "@/lib/secrets";
import { hashIdentifier } from "@/lib/crypto";

const devLoginEnabled = () => process.env.DEV_LOGIN === "true" && process.env.NODE_ENV !== "production";
/** Hosted demo tenants (env DEMO_FIRMS=demo). Persona sign-in works only there, and only for fictional @demo.test people. */
const isDemoFirm = (firm: Pick<Firm, "slug"> | null) =>
  !!firm && (process.env.DEMO_FIRMS ?? "").split(",").map(s => s.trim()).filter(Boolean).includes(firm.slug);
const DEMO_EMAIL = /@demo\.test$/i;

async function hostOf(req?: Request): Promise<string> {
  if (req) return req.headers.get("x-forwarded-host") || req.headers.get("host") || "";
  const h = await headers();
  return h.get("x-forwarded-host") || h.get("host") || "";
}

async function findActivePerson(firm: Firm, email: string) {
  return withFirm(firm.id, async tx => {
    const [p] = await tx.select().from(schema.people).where(and(
      eq(schema.people.workEmail, email.toLowerCase().trim()), eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt)));
    return p ?? null;
  });
}

async function recordSignIn(firm: Firm | null, email: string | null, personId: string | null, outcome: string, req?: Request) {
  await platformDb.insert(schema.signIns).values({
    firmId: firm?.id ?? null, personId, email: email ? hashIdentifier(email.toLowerCase()) : null, outcome,
    ipHash: hashIdentifier(req?.headers.get("x-forwarded-for")?.split(",")[0]), userAgent: req?.headers.get("user-agent")?.slice(0, 200) ?? null,
  }).catch(() => {});
}

const ABSOLUTE_HOURS = 8;
const idleCache = new Map<string, { minutes: number; at: number }>();
async function idleMinutesFor(firm: Firm | null): Promise<number> {
  const override = Number(process.env.SESSION_IDLE_SECONDS_FOR_TESTS);
  if (override > 0 && process.env.NODE_ENV !== "production") return override / 60;
  if (!firm) return 30;
  const hit = idleCache.get(firm.id);
  if (hit && Date.now() - hit.at < 60_000) return hit.minutes;
  const [s] = await withFirm(firm.id, tx => tx.select({ m: schema.firmSettings.sessionIdleMinutes }).from(schema.firmSettings)).catch(() => []);
  const minutes = Math.min(Math.max(s?.m ?? 30, 5), 480);
  idleCache.set(firm.id, { minutes, at: Date.now() });
  return minutes;
}

export const { handlers, auth, signIn, signOut } = NextAuth(async (req): Promise<NextAuthConfig> => {
  const firm = await firmByHost(await hostOf(req));
  const providers: NextAuthConfig["providers"] = [];

  if (firm?.entraTenantId && firm.entraClientId && firm.entraSecretRef) {
    const secret = await getSecret(firm.entraSecretRef);
    if (secret) providers.push(MicrosoftEntraID({
      clientId: firm.entraClientId, clientSecret: secret,
      issuer: `https://login.microsoftonline.com/${firm.entraTenantId}/v2.0`,
    }));
  }
  if (devLoginEnabled()) {
    providers.push(Credentials({
      id: "dev", name: "Development sign-in", credentials: { email: { label: "Email", type: "email" } },
      async authorize(creds) {
        if (!firm) return null;
        const p = await findActivePerson(firm, String(creds?.email || ""));
        return p ? { id: p.id, email: p.workEmail, name: `${p.firstName} ${p.lastName}` } : null;
      },
    }));
  }

  if (isDemoFirm(firm)) {
    providers.push(Credentials({
      id: "demo", name: "Demo persona", credentials: { email: { label: "Email", type: "email" }, code: { label: "Access code", type: "password" } },
      async authorize(creds) {
        const email = String(creds?.email || "");
        if (!firm || !DEMO_EMAIL.test(email)) return null;
        // A hosted demo shows real names (public team page), so it sits behind an access code shared with the prospect.
        const code = process.env.DEMO_ACCESS_CODE;
        if (code && String(creds?.code ?? "").trim() !== code) return null;
        const p = await findActivePerson(firm, email);
        return p ? { id: p.id, email: p.workEmail, name: `${p.firstName} ${p.lastName}` } : null;
      },
    }));
  }

  // Sessions end after a period without activity (firm setting, 30 minutes by default) and, however active, 8 hours
  // after sign-in. Reading the session in a route handler does not renew the cookie, so the portal page renews it
  // through /api/auth/session while the person is clicking or typing (components/PeoplePortal.tsx).
  const idleMinutes = await idleMinutesFor(firm);
  return {
    providers,
    trustHost: true,
    session: { strategy: "jwt", maxAge: Math.round(idleMinutes * 60) },
    pages: { signIn: "/signin", error: "/signin" },
    callbacks: {
      async signIn({ user, profile, account }) {
        const email = user.email?.toLowerCase();
        if (!firm || !email) { await recordSignIn(firm, email ?? null, null, "no_firm", req); return false; }
        const person = await findActivePerson(firm, email);
        if (!person) { await recordSignIn(firm, email, null, "not_on_staff_list", req); return false; }
        if (account?.provider === "demo" && !isDemoFirm(firm)) { await recordSignIn(firm, email, person.id, "demo_refused", req); return false; }
        // Bind the Entra object id on first sign-in; refuse a different identity using the same email later.
        const oid = account?.provider === "microsoft-entra-id" ? String((profile as any)?.oid ?? "") : "";
        if (oid) {
          if (person.entraObjectId && person.entraObjectId !== oid) { await recordSignIn(firm, email, person.id, "identity_mismatch", req); return false; }
          if (!person.entraObjectId) await withFirm(firm.id, tx => tx.update(schema.people).set({ entraObjectId: oid }).where(eq(schema.people.id, person.id)));
        }
        await recordSignIn(firm, email, person.id, "ok", req);
        return true;
      },
      async jwt({ token, user, profile }) {
        if (user && firm) {
          const p = await findActivePerson(firm, String(user.email));
          if (p) {
            token.personId = p.id; token.firmId = firm.id; token.signedInAt = Date.now();
            // P10: when the person last entered their credentials. Microsoft reports it as auth_time when the firm's
            // app registration includes that optional claim; a silent single-sign-on then does not count as recent.
            const authTime = Number((profile as { auth_time?: number } | undefined)?.auth_time);
            token.authAt = authTime > 0 ? authTime * 1000 : Date.now();
          }
        }
        if (typeof token.signedInAt === "number" && Date.now() - token.signedInAt > ABSOLUTE_HOURS * 3_600_000) return null;
        return token;
      },
      async session({ session, token }) {
        (session as any).personId = token.personId;
        (session as any).firmId = token.firmId;
        (session as any).authAt = token.authAt ?? token.signedInAt;
        return session;
      },
    },
  };
});

export const hasEntra = async (firm: Firm | null) => !!(firm?.entraTenantId && firm.entraClientId && firm.entraSecretRef);
export { devLoginEnabled, isDemoFirm };

/** Personas offered on the demo sign-in page. */
export async function demoPersonas(firm: Firm) {
  if (!isDemoFirm(firm)) return [];
  return withFirm(firm.id, async tx => (await tx.select().from(schema.people).where(and(eq(schema.people.status, "active"), isNull(schema.people.deactivatedAt))))
    .filter(p => DEMO_EMAIL.test(p.workEmail) && p.onboardingStatus === "complete")
    .map(p => ({ email: p.workEmail, name: `${p.firstName} ${p.lastName}`, title: p.jobTitle ?? "", role: p.role })));
}
