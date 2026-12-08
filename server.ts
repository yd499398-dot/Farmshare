import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { MongoClient, Db, Collection } from "mongodb";

/* =====================================================================
 * FarmShare API
 * Security model (short version):
 *  - No secrets in code. The server refuses to start without a strong JWT_SECRET.
 *  - Every state-changing route needs a signed access token, and every record
 *    is checked against the token's user (ownership), never against client input.
 *  - Email OTP produces a single-use, short-lived "proof" token. Registration
 *    and password reset REQUIRE that proof. Google sign-in REQUIRES a verified
 *    Firebase ID token. Nothing trusts an email address sent by the client.
 *  - Strict input validation / field whitelists (no raw req.body into Mongo).
 *  - Layered rate limits + per-account lockout + token revocation on password change.
 *  - CORS allow-list, Authorization header (no cookies => no CSRF), tight body size.
 * ===================================================================== */

const app = express();
const PORT = Number(process.env.PORT || 10000);
const IS_PROD = process.env.NODE_ENV === "production" || Boolean(process.env.RENDER);

// ---------- Required configuration (fail fast, never fall back to a default secret) ----------
const JWT_SECRET = process.env.JWT_SECRET || "";
if (JWT_SECRET.length < 32) {
  console.error("[FarmShare] FATAL: JWT_SECRET must be set and at least 32 characters long.");
  process.exit(1);
}
const mongoUri = process.env.MONGODB_URI;
if (!mongoUri) {
  console.error("[FarmShare] FATAL: MONGODB_URI is required.");
  process.exit(1);
}
const dbName = process.env.MONGODB_DB_NAME || "farmshare";
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "project-ea3ce"; // public identifier, not a secret
const TOKEN_ISSUER = "farmshare-api";

const csvEnv = (name: string) => (process.env[name] || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ADMIN_EMAILS = csvEnv("ADMIN_EMAILS");
const OWNER_EMAILS = csvEnv("OWNER_EMAILS");
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
if (IS_PROD && CORS_ORIGINS.length === 0) {
  console.warn("[FarmShare] WARNING: CORS_ORIGINS is empty - browsers from other origins will be blocked.");
}

// ---------- App hardening ----------
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

const DEV_ORIGINS = ["http://localhost:5173", "http://localhost:3000", "http://127.0.0.1:5173", "http://127.0.0.1:3000"];
// Origins used by the installed Android app (Capacitor WebView). Only code bundled inside the app runs there.
const APP_ORIGINS = ["https://localhost", "capacitor://localhost"];
const allowedOrigins = new Set([...CORS_ORIGINS, ...APP_ORIGINS, ...(IS_PROD ? [] : DEV_ORIGINS)]);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true); // server-to-server, curl, health checks
      return cb(null, allowedOrigins.has(origin.replace(/\/$/, "")));
    },
    credentials: false, // we use the Authorization header, never cookies
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    maxAge: 600
  })
);

app.use(express.json({ limit: "20kb", strict: true }));

/** Reject NoSQL-operator style keys ("$ne", "a.b") anywhere in the JSON body. */
function hasDangerousKeys(value: unknown, depth = 0): boolean {
  if (depth > 6) return true;
  if (Array.isArray(value)) return value.some((v) => hasDangerousKeys(v, depth + 1));
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.startsWith("$") || k.includes(".") || k === "__proto__" || k === "constructor") return true;
      if (hasDangerousKeys(v, depth + 1)) return true;
    }
  }
  return false;
}
app.use((req, res, next) => {
  if (req.body && hasDangerousKeys(req.body)) return res.status(400).json({ error: "Invalid request body." });
  next();
});

// ---------- Rate limiting ----------
const limiterBase = { standardHeaders: true, legacyHeaders: false } as const;
const tooMany = (msg: string) => ({ error: msg });
const ipKey = (req: Request) => ipKeyGenerator(req.ip || "unknown");
const emailKey = (req: Request) => ipKey(req) + "|" + normalizeEmail(req.body?.email || req.query?.email);

app.use(rateLimit({ ...limiterBase, windowMs: 15 * 60 * 1000, limit: 300, message: tooMany("Too many requests. Please slow down.") }));
const authLimiter = rateLimit({ ...limiterBase, windowMs: 15 * 60 * 1000, limit: 40, message: tooMany("Too many attempts. Try again in a few minutes.") });
const loginLimiter = rateLimit({ ...limiterBase, windowMs: 15 * 60 * 1000, limit: 8, skipSuccessfulRequests: true, keyGenerator: emailKey, message: tooMany("Too many failed sign-in attempts. Try again in 15 minutes.") });
const otpSendLimiter = rateLimit({ ...limiterBase, windowMs: 10 * 60 * 1000, limit: 3, keyGenerator: emailKey, message: tooMany("Too many code requests. Please wait 10 minutes.") });
const otpSendIpLimiter = rateLimit({ ...limiterBase, windowMs: 60 * 60 * 1000, limit: 10, keyGenerator: ipKey, message: tooMany("Too many code requests from this network. Try again later.") });
const otpVerifyLimiter = rateLimit({ ...limiterBase, windowMs: 15 * 60 * 1000, limit: 10, keyGenerator: emailKey, message: tooMany("Too many code attempts. Try again later.") });
const writeLimiter = rateLimit({ ...limiterBase, windowMs: 60 * 60 * 1000, limit: 60, keyGenerator: (req: Request) => (req as AuthRequest).user?.uid || ipKey(req), message: tooMany("Too many changes. Please try again later.") });

// ---------- Database ----------
let db: Db;
let client: MongoClient;
const collections = {} as Record<string, Collection<any>>;

// ---------- Small helpers ----------
const iso = () => new Date().toISOString();
const makeId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
const PHONE_RE = /^[+0-9 ()-]{7,20}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeEmail(email: unknown): string {
  return typeof email === "string" ? email.trim().toLowerCase().slice(0, 254) : "";
}
const isEmail = (e: string) => e.length <= 254 && EMAIL_RE.test(e);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const hmac = (...parts: string[]) => crypto.createHmac("sha256", JWT_SECRET).update(parts.join("|")).digest("hex");
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Server-side password policy (mirrors the UI so it can't be bypassed by calling the API directly). */
function passwordProblem(pw: string): string | null {
  if (pw.length < 8) return "Password must be at least 8 characters.";
  if (Buffer.byteLength(pw) > 72) return "Password is too long (max 72 bytes).";
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[0-9]/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
    return "Password needs an uppercase letter, a lowercase letter, a number and a special character.";
  }
  return null;
}

interface AuthUser { uid: string; email: string; role: string; displayName?: string }
interface AuthRequest extends Request { user?: AuthUser }

const DUMMY_HASH = bcrypt.hashSync("farmshare-dummy-password", 12); // equalises timing for unknown emails

async function audit(event: string, req: Request, uid?: string) {
  try {
    await collections.audit_logs?.insertOne({ id: makeId("audit"), event, uid: uid || null, ip: req.ip || null, at: iso() });
  } catch { /* auditing must never break a request */ }
}

// ---------- Tokens ----------
function accessTokenFor(user: any) {
  return jwt.sign({ typ: "access", uid: user.uid, tv: user.tokenVersion || 0 }, JWT_SECRET, { algorithm: "HS256", issuer: TOKEN_ISSUER, expiresIn: "7d" });
}

function publicUser(user: any) {
  const { _id, passwordHash, tokenVersion, failedLogins, lockUntil, ...safe } = user;
  return safe;
}

async function authenticate(req: AuthRequest): Promise<AuthUser | null> {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return null;
  try {
    const p = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"], issuer: TOKEN_ISSUER }) as any;
    if (p.typ !== "access" || typeof p.uid !== "string") return null;
    const user = await collections.users.findOne({ uid: p.uid });
    if (!user || (user.tokenVersion || 0) !== (p.tv || 0)) return null; // revoked (password changed / reset)
    return { uid: user.uid, email: user.email, role: user.role || "customer", displayName: user.displayName };
  } catch {
    return null;
  }
}

const auth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const u = await authenticate(req);
  if (!u) return res.status(401).json({ error: "Please sign in to continue." });
  req.user = u;
  next();
};
const optionalAuth = async (req: AuthRequest, _res: Response, next: NextFunction) => {
  req.user = (await authenticate(req)) || undefined;
  next();
};
const adminOnly = (req: AuthRequest, res: Response, next: NextFunction) => {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Admin access required." });
  next();
};

function roleForNewUser(email: string): "admin" | "owner" | "customer" {
  return ADMIN_EMAILS.includes(email) ? "admin" : OWNER_EMAILS.includes(email) ? "owner" : "customer";
}

// Single-use proof that an email address was verified by OTP.
function otpProofToken(email: string, purpose: string, tid: string) {
  return jwt.sign({ typ: "otp", email, purpose, tid }, JWT_SECRET, { algorithm: "HS256", issuer: TOKEN_ISSUER, expiresIn: "15m" });
}
async function consumeOtpProof(proof: unknown, email: string, purpose: "signup" | "reset"): Promise<boolean> {
  if (typeof proof !== "string" || !proof) return false;
  try {
    const p = jwt.verify(proof, JWT_SECRET, { algorithms: ["HS256"], issuer: TOKEN_ISSUER }) as any;
    if (p.typ !== "otp" || p.email !== email || p.purpose !== purpose) return false;
    const removed = await collections.verification_codes.findOneAndDelete({ email, purpose, tid: p.tid, verified: true });
    return Boolean(removed); // deleted => cannot be replayed
  } catch {
    return false;
  }
}

// ---------- Firebase ID token verification (Google sign-in) ----------
let certCache: { certs: Record<string, string>; expires: number } | null = null;
async function googleCerts(): Promise<Record<string, string>> {
  if (certCache && certCache.expires > Date.now()) return certCache.certs;
  const r = await fetch("https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com");
  if (!r.ok) throw new Error("Could not load Google certificates");
  const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1] || 3600);
  certCache = { certs: (await r.json()) as Record<string, string>, expires: Date.now() + maxAge * 1000 };
  return certCache.certs;
}
async function verifyFirebaseIdToken(idToken: string) {
  const decoded = jwt.decode(idToken, { complete: true }) as any;
  const kid = decoded?.header?.kid;
  const certs = await googleCerts();
  if (!kid || !certs[kid]) throw new Error("Unknown signing key");
  const claims = jwt.verify(idToken, certs[kid], {
    algorithms: ["RS256"],
    audience: FIREBASE_PROJECT_ID,
    issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`
  }) as any;
  if (!claims.sub || !claims.email || claims.email_verified !== true) throw new Error("Google account email is not verified");
  if (claims.firebase?.sign_in_provider !== "google.com") throw new Error("Unsupported sign-in provider");
  return claims as { sub: string; email: string; name?: string; picture?: string };
}

// ---------- Email ----------
function parseFrom(input: string) {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(input || "");
  if (m) return { name: m[1].replace(/^"|"$/g, "") || "FarmShare", email: m[2].trim() };
  return { name: "FarmShare", email: (input || "").trim() };
}

async function sendEmail(to: string, subject: string, html: string, textBody: string): Promise<boolean> {
  const fromRaw = process.env.EMAIL_FROM || (process.env.GMAIL_USER ? `FarmShare <${process.env.GMAIL_USER}>` : "");
  const from = parseFrom(fromRaw);

  if (process.env.BREVO_API_KEY) {
    try {
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: from, to: [{ email: to }], subject, htmlContent: html, textContent: textBody })
      });
      if (!r.ok) { console.warn("[FarmShare] Brevo rejected the email, status", r.status); return false; }
      return true;
    } catch (err: any) { console.warn("[FarmShare] Brevo error:", err?.message || "unknown"); return false; }
  }

  const gmailPass = (process.env.GMAIL_APP_PASS || "").replace(/\s+/g, "");
  if (process.env.GMAIL_USER && gmailPass) {
    try {
      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com", port: 465, secure: true,
        auth: { user: process.env.GMAIL_USER, pass: gmailPass },
        connectionTimeout: 10000, socketTimeout: 15000
      });
      await transporter.sendMail({ from: fromRaw || process.env.GMAIL_USER, to, subject, html, text: textBody });
      return true;
    } catch (err: any) { console.warn("[FarmShare] Gmail SMTP error:", err?.message || "unknown"); return false; }
  }
  console.warn("[FarmShare] No email provider configured. Set BREVO_API_KEY.");
  return false;
}

// ---------- Pricing / settings ----------
const CATEGORIES = ["Tractors", "Harvesters", "Tillage", "Seeding", "Irrigation"];

const INITIAL_SETTINGS: any = {
  _id: "platform",
  defaultCommissionRate: 2.5,
  feeModel: "add_to_customer",
  gstRatePercent: 18,
  minPayoutAmountINR: 500,
  categoryRates: { Tractors: 2.5, Harvesters: 3, Tillage: 2.5, Seeding: 2.5, Irrigation: 2, Other: 2.5 },
  createdAt: iso(),
  updatedAt: iso()
};
let settingsCache: any = INITIAL_SETTINGS;

function calculatePrice(pricePerDay: number, days: number, deliveryFee = 0, securityDeposit = 0, category = "Other") {
  const rentalDays = Math.min(365, Math.max(1, Math.floor(Number(days)) || 1));
  const base = Math.round(pricePerDay * 100) * rentalDays;
  const delivery = Math.round(deliveryFee * 100);
  const deposit = Math.round(securityDeposit * 100);
  const rate = Number(settingsCache.categoryRates?.[category] || settingsCache.defaultCommissionRate || 2.5);
  const commission = Math.round((base * rate) / 100);
  const tax = Math.round((commission * Number(settingsCache.gstRatePercent || 18)) / 100);
  const total = base + delivery + deposit + commission + tax;
  return {
    rentalDays,
    baseAmount: base / 100,
    deliveryFee: delivery / 100,
    securityDeposit: deposit / 100,
    commissionRate: rate,
    commissionAmount: commission / 100,
    taxAmount: tax / 100,
    totalCustomerPayable: total / 100,
    ownerGrossAmount: (base + delivery) / 100,
    ownerCommissionDeducted: 0,
    ownerNetAmount: (base + delivery) / 100,
    feeModel: "add_to_customer"
  };
}

// Demo listings. Intentionally contain NO phone numbers or e-mail addresses.
const SEED_EQUIPMENT = [
  { id: 1, name: "John Deere 5050D Tractor", category: "Tractors", price: 4200, location: "Springfield Farm, 5 miles away", owner: "Robert K.", ownerId: "seed_robert", rating: 4.8, image: "https://images.unsplash.com/photo-1595974482597-4b8da8879bc5?auto=format&fit=crop&w=800&q=80", description: "Reliable 50 HP tractor suitable for heavy tillage and haulage. Well maintained and regularly serviced." },
  { id: 2, name: "Heavy Duty Disc Harrow", category: "Tillage", price: 1700, location: "Miller's Ranch, 12 miles away", owner: "Sarah M.", ownerId: "seed_sarah", rating: 4.5, image: "https://images.unsplash.com/photo-1589923188651-268a9765e432?auto=format&fit=crop&w=800&q=80", description: "Perfect for breaking up virgin land and chopping up crop residue." },
  { id: 3, name: "Combine Harvester S700", category: "Harvesters", price: 16500, location: "Oakhaven Fields, 8 miles away", owner: "Jim B.", ownerId: "seed_jim", rating: 4.9, image: "https://images.unsplash.com/photo-1589923188900-85dae523342b?auto=format&fit=crop&w=800&q=80", description: "High-capacity automated combine harvester. Excellent for large-scale wheat and corn harvesting." },
  { id: 4, name: "Precision Seed Drill", category: "Seeding", price: 2900, location: "Pine Valley, 3 miles away", owner: "Elena W.", ownerId: "seed_elena", rating: 4.7, image: "https://images.unsplash.com/photo-1594771804886-a933bb2d609b?auto=format&fit=crop&w=800&q=80", description: "Ensures uniform seed placement at precise depths. Greatly improves germination rates." },
  { id: 5, name: "Portable Irrigation Pump", category: "Irrigation", price: 1250, location: "Riverdale Farms, 6 miles away", owner: "Tom H.", ownerId: "seed_tom", rating: 4.2, image: "https://images.unsplash.com/photo-1560493676-04071c5f467b?auto=format&fit=crop&w=800&q=80", description: "Gas-powered portable water pump. Moves up to 500 gallons per minute." },
  { id: 6, name: "Compact Utility Tractor", category: "Tractors", price: 3300, location: "Green Acres, 2 miles away", owner: "Lisa T.", ownerId: "seed_lisa", rating: 4.6, image: "https://images.unsplash.com/photo-1534073133331-c4b62a557083?auto=format&fit=crop&w=800&q=80", description: "Versatile compact tractor ideal for small farms, landscaping, and loader work." }
];

// ---------- Projections (what leaves the server) ----------
function equipmentView(e: any, signedIn: boolean) {
  const out: any = {
    id: e.id, name: e.name, category: e.category, price: e.price, location: e.location,
    owner: e.owner, ownerId: e.ownerId, rating: e.rating, image: e.image, description: e.description, createdAt: e.createdAt
  };
  // Contact details are only shown to signed-in users - never to anonymous scrapers. E-mail is never exposed.
  if (signedIn) { out.address = e.address; out.ownerPhone = e.ownerPhone; }
  return out;
}

async function rentalViews(rentals: any[], viewer: AuthUser) {
  const ids = [...new Set(rentals.map((r) => Number(r.equipmentId ?? r.equipment?.id)).filter(Number.isFinite))];
  const live = ids.length ? await collections.equipment.find({ id: { $in: ids } }).toArray() : [];
  const byId = new Map(live.map((e) => [e.id, e]));
  return rentals.map((r) => {
    const eid = Number(r.equipmentId ?? r.equipment?.id);
    const eq = byId.get(eid) || r.equipment || {};
    const isRenter = r.userId === viewer.uid;
    const isOwner = r.ownerId === viewer.uid;
    const confirmed = ["accepted", "active", "completed"].includes(r.status);
    const equipment: any = {
      id: eid, name: eq.name ?? r.equipmentName, category: eq.category, price: eq.price, location: eq.location,
      owner: eq.owner ?? r.ownerName, ownerId: eq.ownerId ?? r.ownerId, rating: eq.rating ?? 5, image: eq.image, description: eq.description
    };
    if ((isRenter && confirmed) || isOwner || viewer.role === "admin") { equipment.address = eq.address; equipment.ownerPhone = eq.ownerPhone; }
    const view: any = {
      id: r.id, equipment, startDate: r.startDate, endDate: r.endDate, totalCost: r.totalCost, status: r.status,
      hasReviewed: Boolean(r.hasReviewed), userId: r.userId, ownerId: r.ownerId, ownerName: r.ownerName,
      renterName: r.renterName, createdAt: r.createdAt, acceptedAt: r.acceptedAt
    };
    if (isRenter || isOwner || viewer.role === "admin") { view.userEmail = r.userEmail; view.renterPhone = r.renterPhone; }
    return view;
  });
}

// ---------- Routes: health ----------
app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
app.get("/api/system/status", (_req, res) => res.json({ status: "operational" })); // no infrastructure details

// ---------- Routes: auth ----------
// NOTE: reveals whether an email is registered (needed by the sign-up UX). It is strictly rate-limited.
app.get("/api/auth/check-user", authLimiter, otpVerifyLimiter, async (req, res) => {
  const email = normalizeEmail(req.query.email);
  if (!isEmail(email)) return res.status(400).json({ exists: false, error: "A valid email is required." });
  res.json({ exists: Boolean(await collections.users.findOne({ email }, { projection: { _id: 1 } })) });
});

app.post("/api/auth/send-verification-code", otpSendIpLimiter, otpSendLimiter, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const name = text(req.body?.name, 60) || "Farmer";
  const purpose = req.body?.purpose === "reset" ? "reset" : "signup";
  if (!isEmail(email)) return res.status(400).json({ success: false, error: "A valid email is required." });

  const existing = await collections.users.findOne({ email }, { projection: { _id: 1 } });
  if (purpose === "reset" && !existing) return res.status(404).json({ success: false, error: "No account found with this email." });
  if (purpose === "signup" && existing) return res.status(409).json({ success: false, error: "An account already exists with this email." });

  const code = String(crypto.randomInt(100000, 1000000));
  await collections.verification_codes.deleteMany({ email, purpose });
  await collections.verification_codes.insertOne({
    email, purpose, codeHash: hmac("otp", email, purpose, code), attempts: 0, verified: false,
    createdAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60 * 1000)
  });

  const subject = purpose === "reset" ? "Your FarmShare password reset code" : "Your FarmShare verification code";
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #e7e5e4;border-radius:16px"><h2 style="color:#166534">FarmShare</h2><p>Hello ${escapeHtml(name)},</p><p>Your one-time code is:</p><div style="font-size:34px;font-weight:800;letter-spacing:8px;color:#15803d;text-align:center;padding:18px;background:#f0fdf4;border-radius:12px">${code}</div><p>It expires in 10 minutes. If you did not request it, you can ignore this email - never share this code with anyone.</p></div>`;
  const sent = await sendEmail(email, subject, html, `Your FarmShare code is ${code}. It expires in 10 minutes. Never share it.`);
  if (!sent) return res.status(502).json({ success: false, error: "Could not send the verification email. Please try again in a moment." });
  res.json({ success: true, message: "Verification code sent. Check your inbox (and spam folder)." });
});

app.post("/api/auth/verify-code", otpVerifyLimiter, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const purpose = req.body?.purpose === "reset" ? "reset" : "signup";
  const code = text(req.body?.code, 12);
  const fail = () => res.status(400).json({ verified: false, error: "Invalid or expired verification code." });
  if (!isEmail(email) || !/^\d{6}$/.test(code)) return fail();

  const record = await collections.verification_codes.findOne({ email, purpose, verified: false });
  if (!record || record.expiresAt <= new Date()) return fail();
  if (record.attempts >= 5) { await collections.verification_codes.deleteOne({ _id: record._id }); return fail(); }

  if (!safeEqual(record.codeHash, hmac("otp", email, purpose, code))) {
    await collections.verification_codes.updateOne({ _id: record._id }, { $inc: { attempts: 1 } });
    return fail();
  }
  const tid = crypto.randomBytes(16).toString("hex");
  await collections.verification_codes.updateOne({ _id: record._id }, { $set: { verified: true, tid, expiresAt: new Date(Date.now() + 15 * 60 * 1000) } });
  res.json({ verified: true, verificationToken: otpProofToken(email, purpose, tid), message: "Email verified successfully." });
});

app.post("/api/auth/register", authLimiter, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const name = text(req.body?.name, 60) || "Farmer";
  const phone = text(req.body?.phone, 20);

  if (!isEmail(email)) return res.status(400).json({ error: "A valid email is required." });
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(400).json({ error: pwProblem });
  if (phone && !PHONE_RE.test(phone)) return res.status(400).json({ error: "Phone number looks invalid." });

  if (!(await consumeOtpProof(req.body?.verificationToken, email, "signup"))) {
    return res.status(403).json({ error: "Email verification is required. Please request a new code." });
  }
  if (await collections.users.findOne({ email }, { projection: { _id: 1 } })) {
    return res.status(409).json({ error: "An account already exists with this email. Please sign in." });
  }

  const user = {
    uid: makeId("user"),
    displayName: name,
    email,
    phone,
    address: "",
    photoURL: "https://api.dicebear.com/9.x/initials/svg?seed=" + encodeURIComponent(name),
    role: roleForNewUser(email),
    isVerified: true,
    tokenVersion: 0,
    createdAt: iso(),
    updatedAt: iso(),
    passwordHash: await bcrypt.hash(password, 12)
  };
  try {
    await collections.users.insertOne(user);
  } catch {
    return res.status(409).json({ error: "An account already exists with this email. Please sign in." });
  }
  await audit("register", req, user.uid);
  res.status(201).json({ user: publicUser(user), token: accessTokenFor(user) });
});

const MAX_FAILED_LOGINS = 5;
const LOCK_MS = 15 * 60 * 1000;

app.post("/api/auth/login", authLimiter, loginLimiter, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === "string" ? req.body.password.slice(0, 200) : "";
  const generic = () => res.status(401).json({ error: "Incorrect email or password." });
  if (!isEmail(email) || !password) return generic();

  const user = await collections.users.findOne({ email });
  if (user?.lockUntil && new Date(user.lockUntil) > new Date()) {
    return res.status(429).json({ error: "Account temporarily locked after repeated failures. Try again in 15 minutes or reset your password." });
  }
  const ok = await bcrypt.compare(password, user?.passwordHash || DUMMY_HASH);
  if (!user || !user.passwordHash || !ok) {
    if (user) {
      const failed = (user.failedLogins || 0) + 1;
      await collections.users.updateOne({ _id: user._id }, { $set: failed >= MAX_FAILED_LOGINS ? { failedLogins: 0, lockUntil: new Date(Date.now() + LOCK_MS) } : { failedLogins: failed } });
      if (failed >= MAX_FAILED_LOGINS) await audit("account_locked", req, user.uid);
    }
    return generic();
  }
  await collections.users.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lockUntil: null } });
  res.json({ user: publicUser(user), token: accessTokenFor(user) });
});

app.post("/api/auth/reset-password", authLimiter, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(400).json({ error: pwProblem });
  if (!isEmail(email) || !(await consumeOtpProof(req.body?.verificationToken, email, "reset"))) {
    return res.status(403).json({ error: "Email verification is required. Please request a new code." });
  }
  const user = await collections.users.findOne({ email });
  if (!user) return res.status(404).json({ error: "Account not found." });

  await collections.users.updateOne(
    { _id: user._id },
    { $set: { passwordHash: await bcrypt.hash(password, 12), updatedAt: iso(), isVerified: true, failedLogins: 0, lockUntil: null }, $inc: { tokenVersion: 1 } } // signs out every other session
  );
  const updated = await collections.users.findOne({ _id: user._id });
  await audit("password_reset", req, user.uid);
  res.json({ user: publicUser(updated), token: accessTokenFor(updated) });
});

// Google sign-in: the client sends a Firebase ID token; we verify its signature, audience, issuer and email.
app.post("/api/auth/google", authLimiter, async (req, res) => {
  const idToken = typeof req.body?.idToken === "string" ? req.body.idToken : "";
  if (!idToken || idToken.length > 4096) return res.status(400).json({ error: "Google sign-in token is required." });
  let claims;
  try {
    claims = await verifyFirebaseIdToken(idToken);
  } catch {
    return res.status(401).json({ error: "Google sign-in could not be verified. Please try again." });
  }
  const email = normalizeEmail(claims.email);
  let user = await collections.users.findOne({ email });
  if (!user) {
    user = {
      uid: makeId("google"),
      email,
      displayName: text(claims.name, 60) || email.split("@")[0],
      phone: "",
      address: "",
      photoURL: typeof claims.picture === "string" && claims.picture.startsWith("https://") ? claims.picture.slice(0, 500) : "",
      role: roleForNewUser(email),
      isVerified: true,
      tokenVersion: 0,
      createdAt: iso(),
      updatedAt: iso()
    };
    try { await collections.users.insertOne(user); } catch { user = await collections.users.findOne({ email }); }
  }
  if (!user) return res.status(500).json({ error: "Could not complete sign-in." });
  await audit("google_login", req, user.uid);
  res.json({ user: publicUser(user), token: accessTokenFor(user) });
});

app.patch("/api/auth/profile", auth, writeLimiter, async (req: AuthRequest, res) => {
  const displayName = text(req.body?.displayName, 60);
  const phone = text(req.body?.phone, 20);
  const address = text(req.body?.address, 200);
  if (!displayName) return res.status(400).json({ error: "Name is required." });
  if (phone && !PHONE_RE.test(phone)) return res.status(400).json({ error: "Phone number looks invalid." });
  const result = await collections.users.findOneAndUpdate(
    { uid: req.user!.uid },
    { $set: { displayName, phone, address, updatedAt: iso() } },
    { returnDocument: "after" }
  );
  if (!result) return res.status(404).json({ error: "User not found." });
  res.json({ user: publicUser(result) });
});

app.patch("/api/auth/password", auth, authLimiter, async (req: AuthRequest, res) => {
  const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
  const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const pwProblem = passwordProblem(newPassword);
  if (pwProblem) return res.status(400).json({ error: pwProblem });

  const user = await collections.users.findOne({ uid: req.user!.uid });
  if (!user) return res.status(404).json({ error: "User not found." });
  if (user.passwordHash && !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    return res.status(403).json({ error: "Current password is incorrect." });
  }
  await collections.users.updateOne(
    { uid: user.uid },
    { $set: { passwordHash: await bcrypt.hash(newPassword, 12), updatedAt: iso() }, $inc: { tokenVersion: 1 } }
  );
  const updated = await collections.users.findOne({ uid: user.uid });
  await audit("password_change", req, user.uid);
  res.json({ success: true, token: accessTokenFor(updated) }); // fresh token; all older tokens are now invalid
});

// ---------- Routes: equipment ----------
app.get("/api/app/equipment", optionalAuth, async (req: AuthRequest, res) => {
  const list = await collections.equipment.find({}).sort({ createdAt: -1 }).limit(500).toArray();
  res.json({ success: true, data: list.map((e) => equipmentView(e, Boolean(req.user))) });
});

app.post("/api/app/equipment", auth, writeLimiter, async (req: AuthRequest, res) => {
  const b = req.body || {};
  const name = text(b.name, 100);
  const category = text(b.category, 40);
  const price = Number(b.price);
  const location = text(b.location, 120);
  const address = text(b.address, 200) || location;
  const ownerPhone = text(b.ownerPhone, 20);
  const description = text(b.description, 1000);
  const image = text(b.image, 500);

  if (name.length < 3) return res.status(400).json({ error: "Equipment name must be at least 3 characters." });
  if (!CATEGORIES.includes(category)) return res.status(400).json({ error: "Please choose a valid category." });
  if (!Number.isFinite(price) || price < 1 || price > 1_000_000) return res.status(400).json({ error: "Daily rate must be between 1 and 1,000,000." });
  if (!location) return res.status(400).json({ error: "Location is required." });
  if (ownerPhone && !PHONE_RE.test(ownerPhone)) return res.status(400).json({ error: "Phone number looks invalid." });
  if (image && !/^https:\/\//i.test(image)) return res.status(400).json({ error: "Image must be an https:// URL." });

  const owned = await collections.equipment.countDocuments({ ownerId: req.user!.uid });
  if (owned >= 50) return res.status(400).json({ error: "Listing limit reached." });

  const item = {
    id: Date.now() * 1000 + crypto.randomInt(1000),
    name, category, price: Math.round(price * 100) / 100, location, address, ownerPhone, description, image,
    owner: req.user!.displayName || "Farmer",
    ownerId: req.user!.uid, // from the verified token, never from the client
    ownerEmail: req.user!.email,
    rating: 5,
    createdAt: iso(), updatedAt: iso()
  };
  await collections.equipment.insertOne(item);
  res.status(201).json({ success: true, data: equipmentView(item, true) });
});

// Public, PII-free: only the date ranges that are already booked (so the calendar can grey them out).
app.get("/api/app/equipment/:id/availability", async (req, res) => {
  const equipmentId = Number(req.params.id);
  if (!Number.isFinite(equipmentId)) return res.status(400).json({ error: "Invalid equipment." });
  const list = await collections.rentals
    .find({ equipmentId, status: { $in: ["accepted", "active"] } }, { projection: { _id: 0, startDate: 1, endDate: 1 } })
    .limit(200).toArray();
  res.json({ success: true, data: list });
});

// ---------- Routes: rentals ----------
const isoDay = (d: string) => (DATE_RE.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z")) ? Date.parse(d + "T00:00:00Z") : NaN);

app.get("/api/app/rentals", auth, async (req: AuthRequest, res) => {
  const me = req.user!;
  const filter = me.role === "admin" ? {} : { $or: [{ userId: me.uid }, { ownerId: me.uid }] };
  const rentals = await collections.rentals.find(filter).sort({ createdAt: -1 }).limit(500).toArray();
  res.json({ success: true, data: await rentalViews(rentals, me) });
});

app.post("/api/app/rentals", auth, writeLimiter, async (req: AuthRequest, res) => {
  const me = req.user!;
  const b = req.body || {};
  const equipmentId = Number(b.equipmentId ?? b.equipment?.id);
  const startDate = text(b.startDate, 10);
  const endDate = text(b.endDate, 10);
  const start = isoDay(startDate), end = isoDay(endDate);
  const today = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");

  if (!Number.isFinite(equipmentId)) return res.status(400).json({ error: "Equipment is required." });
  if (Number.isNaN(start) || Number.isNaN(end)) return res.status(400).json({ error: "Valid rental dates are required." });
  if (start < today - 86400000) return res.status(400).json({ error: "Start date cannot be in the past." });
  if (end < start) return res.status(400).json({ error: "End date cannot be before the start date." });
  const days = Math.max(1, Math.ceil((end - start) / 86400000));
  if (days > 90) return res.status(400).json({ error: "Rentals are limited to 90 days." });

  const eq = await collections.equipment.findOne({ id: equipmentId });
  if (!eq) return res.status(404).json({ error: "Equipment not found." });
  if (eq.ownerId === me.uid) return res.status(400).json({ error: "You cannot rent your own equipment." });

  const clash = await collections.rentals.findOne({
    equipmentId, status: { $in: ["accepted", "active"] }, startDate: { $lte: endDate }, endDate: { $gte: startDate }
  });
  if (clash) return res.status(409).json({ error: "This equipment is already booked for those dates." });
  const dup = await collections.rentals.findOne({ equipmentId, userId: me.uid, status: "pending", startDate, endDate });
  if (dup) return res.status(409).json({ error: "You already have a pending request for these dates." });

  const renterPhone = text(b.renterPhone, 20);
  if (renterPhone && !PHONE_RE.test(renterPhone)) return res.status(400).json({ error: "Phone number looks invalid." });

  const rental = {
    id: makeId("rent"),
    equipmentId,
    equipmentName: eq.name,
    startDate, endDate,
    totalCost: Math.round(eq.price * days * 100) / 100, // computed on the server from the stored price
    status: "pending",
    hasReviewed: false,
    userId: me.uid,
    userEmail: me.email,
    renterName: text(b.renterName, 60) || me.displayName || "Farmer",
    renterPhone,
    ownerId: eq.ownerId,
    ownerName: eq.owner,
    createdAt: iso(), updatedAt: iso()
  };
  await collections.rentals.insertOne(rental);
  res.status(201).json({ success: true, data: (await rentalViews([rental], me))[0] });
});

// Allowed status transitions per role
const OWNER_TRANSITIONS: Record<string, string[]> = { pending: ["accepted", "declined"], accepted: ["completed"], active: ["completed"] };
const RENTER_TRANSITIONS: Record<string, string[]> = { pending: ["cancelled"], accepted: ["cancelled"] };

app.patch("/api/app/rentals/:id", auth, writeLimiter, async (req: AuthRequest, res) => {
  const me = req.user!;
  const next = text(req.body?.status, 20);
  const rental = await collections.rentals.findOne({ id: String(req.params.id) });
  if (!rental) return res.status(404).json({ error: "Rental not found." });

  const isOwner = rental.ownerId === me.uid || me.role === "admin";
  const isRenter = rental.userId === me.uid;
  const allowed = new Set<string>([...(isOwner ? OWNER_TRANSITIONS[rental.status] || [] : []), ...(isRenter ? RENTER_TRANSITIONS[rental.status] || [] : [])]);
  if (!allowed.has(next)) return res.status(403).json({ error: "You cannot make this change to this rental." });

  const set: any = { status: next, updatedAt: iso() };
  if (next === "accepted") {
    const clash = await collections.rentals.findOne({
      id: { $ne: rental.id }, equipmentId: rental.equipmentId, status: { $in: ["accepted", "active"] },
      startDate: { $lte: rental.endDate }, endDate: { $gte: rental.startDate }
    });
    if (clash) return res.status(409).json({ error: "Another booking already covers these dates." });
    set.acceptedAt = iso();
  }
  const result = await collections.rentals.findOneAndUpdate({ id: rental.id, status: rental.status }, { $set: set }, { returnDocument: "after" });
  if (!result) return res.status(409).json({ error: "This rental was just updated. Please refresh." });
  res.json({ success: true, data: (await rentalViews([result], me))[0] });
});

// ---------- Routes: reviews ----------
app.get("/api/app/reviews", async (_req, res) => {
  const list = await collections.reviews.find({}).sort({ createdAt: -1 }).limit(500).toArray();
  res.json({
    success: true,
    data: list.map((r) => ({ id: r.id, equipmentId: r.equipmentId, rating: r.rating, text: r.text, author: r.author, date: r.date, userId: r.userId }))
  });
});

app.post("/api/app/reviews", auth, writeLimiter, async (req: AuthRequest, res) => {
  const me = req.user!;
  const rentalId = text(req.body?.bookingId, 100);
  const rating = Math.round(Number(req.body?.rating));
  const body = text(req.body?.text, 1000) || "Great equipment.";
  if (!rentalId || !(rating >= 1 && rating <= 5)) return res.status(400).json({ error: "A rating from 1 to 5 is required." });

  // Atomically claim the right to review: only the renter, only once, only after completion.
  const rental = await collections.rentals.findOneAndUpdate(
    { id: rentalId, userId: me.uid, status: "completed", hasReviewed: { $ne: true } },
    { $set: { hasReviewed: true, updatedAt: iso() } },
    { returnDocument: "after" }
  );
  if (!rental) return res.status(403).json({ error: "You can only review your own completed rentals, once." });

  const review = {
    id: makeId("review"), rentalId, equipmentId: rental.equipmentId, rating, text: body,
    author: me.displayName || "Farmer", userId: me.uid, date: iso().slice(0, 10), createdAt: iso()
  };
  await collections.reviews.insertOne(review);
  res.status(201).json({ success: true, data: { id: review.id, equipmentId: review.equipmentId, rating, text: body, author: review.author, date: review.date, userId: me.uid } });
});

// ---------- Routes: saved items (always the signed-in user's own) ----------
app.get("/api/app/saved", auth, async (req: AuthRequest, res) => {
  const list = await collections.saved.find({ userId: req.user!.uid }).limit(500).toArray();
  res.json({ success: true, data: list.map((s) => ({ equipmentId: s.equipmentId })) });
});

app.put("/api/app/saved/:equipmentId", auth, writeLimiter, async (req: AuthRequest, res) => {
  const equipmentId = String(Number(req.params.equipmentId));
  if (equipmentId === "NaN") return res.status(400).json({ error: "Invalid equipment." });
  if (!(await collections.equipment.findOne({ id: Number(equipmentId) }, { projection: { _id: 1 } }))) return res.status(404).json({ error: "Equipment not found." });
  await collections.saved.updateOne({ userId: req.user!.uid, equipmentId }, { $setOnInsert: { userId: req.user!.uid, equipmentId, createdAt: iso() } }, { upsert: true });
  res.json({ success: true });
});

app.delete("/api/app/saved/:equipmentId", auth, writeLimiter, async (req: AuthRequest, res) => {
  await collections.saved.deleteOne({ userId: req.user!.uid, equipmentId: String(Number(req.params.equipmentId)) });
  res.json({ success: true });
});

// ---------- Routes: pricing / commission ----------
app.post("/api/marketplace/calculate-price", async (req, res) => {
  const { pricePerDay, days, deliveryFee, securityDeposit, category } = req.body || {};
  const p = Number(pricePerDay), d = Number(days), df = Number(deliveryFee || 0), sd = Number(securityDeposit || 0);
  if (![p, d, df, sd].every((n) => Number.isFinite(n) && n >= 0 && n <= 10_000_000)) return res.status(400).json({ error: "Invalid pricing inputs." });
  res.json({ success: true, data: calculatePrice(p, d, df, sd, text(category, 40) || "Other") });
});

app.get("/api/marketplace/commission", (_req, res) => {
  const { _id, ...safe } = settingsCache;
  res.json({ success: true, data: safe });
});

app.post("/api/marketplace/commission", auth, adminOnly, writeLimiter, async (req: AuthRequest, res) => {
  const current = (await collections.settings.findOne({ _id: "platform" })) || INITIAL_SETTINGS;
  const rate = Number(req.body?.defaultRate ?? current.defaultCommissionRate);
  if (!Number.isFinite(rate) || rate < 2.5 || rate > 25) return res.status(400).json({ error: "Commission must be between 2.5% and 25%." });
  const feeModel = req.body?.feeModel === undefined ? current.feeModel : text(req.body.feeModel, 30);
  if (!["add_to_customer", "deduct_from_owner"].includes(feeModel)) return res.status(400).json({ error: "Invalid fee model." });

  const next = { ...current, defaultCommissionRate: rate, feeModel, updatedAt: iso() };
  await collections.settings.replaceOne({ _id: "platform" }, next, { upsert: true });
  settingsCache = next;
  await collections.audit_logs.insertOne({
    id: makeId("audit"), event: "commission_change", adminEmail: req.user!.email,
    oldRate: current.defaultCommissionRate, newRate: rate, changedAt: iso(), reason: text(req.body?.reason, 200) || "Commission settings updated"
  });
  const { _id, ...safe } = next;
  res.json({ success: true, data: safe });
});

// ---------- Fallbacks ----------
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON." });
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "Request too large." });
  console.error("[FarmShare] Unhandled error:", err?.message || "unknown"); // never log bodies / PII
  res.status(500).json({ error: "Internal server error." });
});

// ---------- Startup: connect to the DB FIRST, then accept traffic ----------
async function ensureIndex(col: string, spec: any, opts: any = {}) {
  try { await collections[col].createIndex(spec, opts); }
  catch (e: any) { console.warn(`[FarmShare] Index on ${col} not created (existing data conflict?):`, e?.message || "unknown"); }
}

async function startDatabase() {
  client = new MongoClient(mongoUri!, { serverSelectionTimeoutMS: 10000, maxPoolSize: 20 });
  await client.connect();
  db = client.db(dbName);
  for (const name of ["users", "equipment", "rentals", "reviews", "saved", "verification_codes", "settings", "audit_logs"]) collections[name] = db.collection(name);

  await ensureIndex("users", { email: 1 }, { unique: true });
  await ensureIndex("users", { uid: 1 }, { unique: true });
  await ensureIndex("verification_codes", { expiresAt: 1 }, { expireAfterSeconds: 0 });
  await ensureIndex("verification_codes", { email: 1, purpose: 1 });
  await ensureIndex("equipment", { id: 1 }, { unique: true });
  await ensureIndex("equipment", { ownerId: 1 });
  await ensureIndex("rentals", { id: 1 }, { unique: true });
  await ensureIndex("rentals", { userId: 1 });
  await ensureIndex("rentals", { ownerId: 1 });
  await ensureIndex("rentals", { equipmentId: 1, status: 1 });
  await ensureIndex("saved", { userId: 1, equipmentId: 1 }, { unique: true });
  await ensureIndex("reviews", { rentalId: 1 });
  await ensureIndex("audit_logs", { at: -1 });

  await collections.settings.updateOne({ _id: "platform" }, { $setOnInsert: INITIAL_SETTINGS }, { upsert: true });
  settingsCache = (await collections.settings.findOne({ _id: "platform" })) || INITIAL_SETTINGS;

  if ((await collections.equipment.countDocuments()) === 0) {
    await collections.equipment.insertMany(SEED_EQUIPMENT.map((x) => ({ ...x, createdAt: iso(), updatedAt: iso() })));
  }
  // One-time privacy clean-up: demo listings created by older versions contained phone numbers / emails.
  await collections.equipment.updateMany({ ownerId: /^seed_/ }, { $unset: { ownerPhone: "", ownerEmail: "", address: "" } });
  console.log("[FarmShare] MongoDB connected.");
}

async function main() {
  await startDatabase();
  const server = app.listen(PORT, "0.0.0.0", () => console.log("[FarmShare] API listening on port " + PORT));
  const shutdown = () => server.close(() => client.close().finally(() => process.exit(0)));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e) => {
  console.error("[FarmShare] FATAL: could not start:", e?.message || "unknown");
  process.exit(1);
});
