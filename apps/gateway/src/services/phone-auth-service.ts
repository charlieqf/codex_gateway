import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
  type KeyObject
} from "node:crypto";
import {
  checkAccessCredentialState,
  desktopPublicModelIds,
  normalizePublicModelId,
  decryptSecret,
  encryptSecret,
  extractUnifiedClientKeyPrefix,
  GatewayError,
  hashPhoneAuthRefreshToken,
  issuePhoneAuthRefreshToken,
  normalizeMainlandChinaPhone,
  phoneLookupHash,
  unifiedClientKeyTokenPrefix,
  verifyAccessCredentialToken,
  verifyUnifiedClientKeyToken,
  type CredentialAuthStore,
  type DeviceCandidate,
  type EnrollExistingPhoneAuthIdentityInput,
  type IdentityAuditFacts,
  type PhoneAuthIdentity,
  type PhoneAuthMethod,
  type PhoneAuthMode,
  type PhoneAuthSession,
  type PhoneAuthStore,
  type PreparePhoneAuthIdentityInput,
  type PlanEntitlementStore,
  type Subject,
  type UnifiedClientKeyRecord,
  type UnifiedClientKeyStore
} from "@codex-gateway/core";
import { resolvePemSecret, resolveProviderApiKey } from "./provider-secret.js";
import {
  isApprovedMedevidenceOrigin,
  phoneAuthLegacyMedevidenceOrigin
} from "../medevidence-origin-policy.js";

export {
  phoneAuthLegacyMedevidenceOrigin,
  phoneAuthMedevidenceOrigin,
  phoneAuthR760MedevidenceOrigin
} from "../medevidence-origin-policy.js";

export const phoneAuthGatewayOrigin =
  "https://goldencode.instmarket.com.au:1443";

export interface PhoneAuthServiceOptions {
  devicePilot?: { subjects: ReadonlySet<string>; grantTtlMs: number; publicKey: KeyObject };
  deviceObservation?: { subjects: ReadonlySet<string>; grantTtlMs: number };
  mode: PhoneAuthMode;
  store: PhoneAuthStore;
  credentialStore: CredentialAuthStore;
  unifiedKeyStore: UnifiedClientKeyStore;
  entitlementStore: PlanEntitlementStore;
  publicGatewayBaseUrl: string;
  issuer: string;
  audience: string;
  activeKid: string | null;
  privateKeyPem: string | null;
  phoneLookupSecret: string | null;
  phoneEncryptionSecret: string | null;
  unifiedKeyRecoverySecret: string | null;
  apiKeyEncryptionSecret: string | null;
  accessTtlSeconds?: number;
  refreshIdleDays?: number;
  sessionAbsoluteDays?: number;
  now?: () => Date;
}

export interface PhoneAuthLoginInput {
  observation?: { intent: "login" | "resume"; operationId: string; secret: string; proof?: string };
  phone: string;
  deviceId: string;
  requestId: string;
}

export interface PhoneAuthRefreshInput {
  refreshToken: string;
  deviceId: string;
  requestId: string;
}

export interface PreparePhoneAuthInput {
  phone: string;
  subjectId: string;
  unifiedKey: string;
  requestId: string;
}

export interface PhoneAuthTokenResponse {
  device_observed?: true;
  status: "authenticated";
  auth_method: PhoneAuthMethod;
  token_type: "Bearer";
  access_token: string;
  expires_in_seconds: number;
  refresh_token: string;
  refresh_idle_expires_in_seconds: number;
  session_absolute_expires_at: string;
  subject: { id: string; state: "active" };
}

export interface PhoneAuthAccessContext {
  session: PhoneAuthSession;
  subjectId: string;
}

/** Internal result: routes send only response; identity never enters the public DTO. */
export interface PhoneAuthResult<T> {
  response: T;
  identity: IdentityAuditFacts;
}

interface AccessTokenPayload {
  iss: string;
  aud: string;
  sub: string;
  sid: string;
  auth_method: PhoneAuthMethod;
  credential_class: "desktop";
  nbf: number;
  iat: number;
  exp: number;
  jti: string;
}

interface ReadyAccount {
  phone: string;
  unifiedKey: UnifiedClientKeyRecord;
  planId: string;
  periodEnd: Date | null;
  capabilities: string[];
}

function phoneResult<T>(response: T, session: PhoneAuthSession, phone: string): PhoneAuthResult<T> {
  return { response, identity: { subjectId: session.subjectId, sessionId: session.id, resolvedPhone: phone, stage: "response" } };
}

function identityError(error: unknown, facts: IdentityAuditFacts): unknown {
  if (!(error instanceof GatewayError)) return error;
  const annotated = new GatewayError({ ...error, message: error.message,
    identityFailure: { ...facts, ...error.identityFailure } });
  annotated.stack = error.stack;
  return annotated;
}

const secondsPerDay = 86_400;
const defaultAccessTtlSeconds = 900;
const defaultRefreshIdleDays = 30;
const defaultSessionAbsoluteDays = 180;

function deviceGrantTtlMs(env: NodeJS.ProcessEnv) {
  const seconds = positiveInteger(Number(env.GATEWAY_DEVICE_GRANT_TTL_SECONDS), "GATEWAY_DEVICE_GRANT_TTL_SECONDS");
  if (!Number.isFinite(new Date(Date.now() + seconds * 1000).getTime())) throw new Error("Invalid grant TTL.");
  return seconds * 1000;
}

function observationOptions(env: NodeJS.ProcessEnv) {
  const subjects = new Set(env.GATEWAY_DEVICE_OBSERVATION_SUBJECTS?.split(",").map(s => s.trim()).filter(Boolean));
  if (!subjects.size) return undefined;
  return { subjects, grantTtlMs: deviceGrantTtlMs(env) };
}

function pilotOptions(env: NodeJS.ProcessEnv): PhoneAuthServiceOptions["devicePilot"] {
  const subjects = new Set(env.GATEWAY_DEVICE_PILOT_SUBJECTS?.split(",").map(s => s.trim()).filter(Boolean));
  if (!subjects.size && !env.GATEWAY_DEVICE_SMS_PUBLIC_KEY) return;
  const key = env.GATEWAY_DEVICE_SMS_PUBLIC_KEY?.replaceAll("\\n", "\n");
  if (!key || !env.GATEWAY_DEVICE_INTERNAL_TOKEN?.trim()) throw new Error("Device pilot requires SMS verification and MedEvidence integration.");
  const publicKey = createPublicKey(key);
  if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Device SMS proof requires an Ed25519 public key.");
  return { subjects, grantTtlMs: deviceGrantTtlMs(env), publicKey };
}

// The SMS issuer signs a single installation and operation, never a reusable account login token.
function verifiedUntil(input: PhoneAuthLoginInput, key: KeyObject, now: Date) {
  const device = input.observation;
  if (device?.intent !== "login" || !device.proof) return;
  const match = /^(\d{10})\.([A-Za-z0-9_-]{86})$/.exec(device.proof);
  if (!match) return;
  const timestamp = Number(match[1]) * 1000;
  if (timestamp > now.getTime() + 30_000 || timestamp + 300_000 <= now.getTime()) return;
  const statement = JSON.stringify(["medevidence-device-v1", input.phone, input.deviceId,
    device.operationId, deviceProof(device.secret), match[1]]);
  if (verify(null, Buffer.from(statement), key, Buffer.from(match[2]!, "base64url"))) return timestamp + 300_000;
}

function deviceProof(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

export function resolvePhoneAuthServiceOptions(
  env: NodeJS.ProcessEnv,
  dependencies: Pick<
    PhoneAuthServiceOptions,
    "store" | "credentialStore" | "unifiedKeyStore" | "entitlementStore" | "now"
  >
): PhoneAuthServiceOptions {
  const mode = resolvePhoneAuthMode(env.GATEWAY_PHONE_AUTH_MODE);
  return {
    ...dependencies,
    mode,
    deviceObservation: observationOptions(env),
    devicePilot: pilotOptions(env),
    publicGatewayBaseUrl: phoneAuthGatewayOrigin,
    issuer:
      env.GATEWAY_PHONE_AUTH_ISSUER?.trim() ||
      `${phoneAuthGatewayOrigin}/gateway/auth/v1`,
    audience: env.GATEWAY_PHONE_AUTH_AUDIENCE?.trim() || "codex-gateway",
    activeKid: env.GATEWAY_PHONE_AUTH_JWT_ACTIVE_KID?.trim() || null,
    privateKeyPem: resolvePemSecret(
      env,
      "GATEWAY_PHONE_AUTH_JWT_PRIVATE_KEY"
    ).apiKey,
    phoneLookupSecret: resolveProviderApiKey(
      env,
      "GATEWAY_PHONE_LOOKUP_HMAC_SECRET"
    ).apiKey,
    phoneEncryptionSecret: resolveProviderApiKey(
      env,
      "GATEWAY_PHONE_DATA_ENCRYPTION_KEY"
    ).apiKey,
    unifiedKeyRecoverySecret: resolveProviderApiKey(
      env,
      "GATEWAY_UNIFIED_KEY_RECOVERY_KEY"
    ).apiKey,
    apiKeyEncryptionSecret:
      env.GATEWAY_API_KEY_ENCRYPTION_SECRET?.trim() || null,
    accessTtlSeconds: boundedPositiveIntegerEnv(
      env.GATEWAY_PHONE_AUTH_ACCESS_TTL_SECONDS,
      defaultAccessTtlSeconds,
      3_600,
      "GATEWAY_PHONE_AUTH_ACCESS_TTL_SECONDS"
    ),
    refreshIdleDays: boundedPositiveIntegerEnv(
      env.GATEWAY_PHONE_AUTH_REFRESH_IDLE_DAYS,
      defaultRefreshIdleDays,
      90,
      "GATEWAY_PHONE_AUTH_REFRESH_IDLE_DAYS"
    ),
    sessionAbsoluteDays: boundedPositiveIntegerEnv(
      env.GATEWAY_PHONE_AUTH_SESSION_ABSOLUTE_DAYS,
      defaultSessionAbsoluteDays,
      365,
      "GATEWAY_PHONE_AUTH_SESSION_ABSOLUTE_DAYS"
    )
  };
}

export class PhoneAuthService {
  readonly mode: PhoneAuthMode;
  readonly publicGatewayBaseUrl: string;
  readonly accessTtlSeconds: number;
  readonly refreshIdleSeconds: number;
  private readonly store: PhoneAuthStore;
  private readonly credentialStore: CredentialAuthStore;
  private readonly unifiedKeyStore: UnifiedClientKeyStore;
  private readonly entitlementStore: PlanEntitlementStore;
  private readonly issuer: string;
  private readonly audience: string;
  private readonly activeKid: string | null;
  private readonly privateKey: KeyObject | null;
  private readonly publicKey: KeyObject | null;
  private readonly phoneLookupSecret: string | null;
  private readonly phoneEncryptionSecret: string | null;
  private readonly unifiedKeyRecoverySecret: string | null;
  private readonly apiKeyEncryptionSecret: string | null;
  private readonly sessionAbsoluteSeconds: number;
  private readonly pilot: PhoneAuthServiceOptions["devicePilot"];
  private readonly observation: PhoneAuthServiceOptions["deviceObservation"];
  private readonly now: () => Date;

  constructor(options: PhoneAuthServiceOptions) {
    this.mode = options.mode;
    this.pilot = options.devicePilot;
    this.observation = options.deviceObservation;
    this.store = options.store;
    this.credentialStore = options.credentialStore;
    this.unifiedKeyStore = options.unifiedKeyStore;
    this.entitlementStore = options.entitlementStore;
    this.publicGatewayBaseUrl = normalizeRequiredBaseUrl(options.publicGatewayBaseUrl);
    this.issuer = options.issuer;
    this.audience = options.audience;
    this.activeKid = options.activeKid;
    this.phoneLookupSecret = options.phoneLookupSecret;
    this.phoneEncryptionSecret = options.phoneEncryptionSecret;
    this.unifiedKeyRecoverySecret = options.unifiedKeyRecoverySecret;
    this.apiKeyEncryptionSecret = options.apiKeyEncryptionSecret;
    this.accessTtlSeconds = positiveInteger(
      options.accessTtlSeconds ?? defaultAccessTtlSeconds,
      "accessTtlSeconds"
    );
    this.refreshIdleSeconds =
      positiveInteger(options.refreshIdleDays ?? defaultRefreshIdleDays, "refreshIdleDays") *
      secondsPerDay;
    this.sessionAbsoluteSeconds =
      positiveInteger(
        options.sessionAbsoluteDays ?? defaultSessionAbsoluteDays,
        "sessionAbsoluteDays"
      ) * secondsPerDay;
    this.now = options.now ?? (() => new Date());

    if (options.privateKeyPem) {
      const privateKey = createPrivateKey(options.privateKeyPem);
      if (privateKey.asymmetricKeyType !== "ed25519") {
        throw new Error("Phone auth JWT private key must be Ed25519.");
      }
      this.privateKey = privateKey;
      this.publicKey = createPublicKey(privateKey);
    } else {
      this.privateKey = null;
      this.publicKey = null;
    }
    if (this.mode === "transition") {
      this.assertRuntimeConfigured();
    }
  }

  phoneHash(phone: string): string {
    const normalized = normalizeMainlandChinaPhone(phone);
    if (!normalized) {
      throw invalidRequest();
    }
    return phoneLookupHash(normalized, this.requiredPhoneLookupSecret());
  }

  /** Called under the Billing association lock; validates without changing keys or entitlements. */
  linkedIdentityPreparation(subject: Subject, requestId: string, now: Date): EnrollExistingPhoneAuthIdentityInput {
    if (this.mode !== "transition") throw new GatewayError({code:"service_unavailable",message:"Phone enrollment is not configured.",httpStatus:503});
    if (subject.state !== "active") throw accountDisabled();
    const phone = normalizeMainlandChinaPhone(subject.phoneNumber ?? "");
    if (!phone) throw invalidRequest();
    const phoneHash = this.phoneHash(phone);
    const byPhone = this.store.getPhoneAuthIdentityByPhoneHash(phoneHash);
    const bySubject = this.store.getPhoneAuthIdentityBySubjectId(subject.id);
    if ((byPhone && byPhone.subjectId !== subject.id) || (bySubject && bySubject.phoneHash !== phoneHash)) throw phoneIdentityConflict();
    if (bySubject && bySubject.state !== "active") throw phoneLoginDisabled();
    const keys = this.unifiedKeyStore.listUnifiedClientKeys({subjectId:subject.id}).filter(key => key.isCurrent);
    const key = keys[0];
    if (keys.length !== 1 || !key || key.credentialClass !== "desktop" || key.revokedAt ||
        key.expiresAt.getTime() <= now.getTime() || !key.tokenCiphertext ||
        (bySubject && bySubject.unifiedKeyId !== key.id)) throw accountMigrationRequired();
    this.recoverUnifiedKey(key);
    this.requireRuntimeBundle(key,now,true);
    // Enrollment is independent of payment. Login retains its normal entitlement checks.
    return {phoneHash,phoneCiphertext:bySubject?.phoneCiphertext ?? encryptSecret(phone,
      requiredSecret(this.phoneEncryptionSecret,"phone encryption")),subjectId:subject.id,
      unifiedKeyId:key.id,requestId,now};
  }

  prepareIdentity(input: PreparePhoneAuthInput): PhoneAuthIdentity {
    const normalizedPhone = normalizeMainlandChinaPhone(input.phone);
    if (!normalizedPhone || !input.subjectId) {
      throw invalidRequest();
    }
    const subject = this.credentialStore.getSubject(input.subjectId);
    if (!subject) {
      throw new GatewayError({
        code: "subject_not_found",
        message: "Subject does not exist.",
        httpStatus: 404
      });
    }
    if (normalizeMainlandChinaPhone(subject.phoneNumber ?? "") !== normalizedPhone) {
      throw new GatewayError({
        code: "account_migration_required",
        message: "The Subject does not have this registered phone.",
        httpStatus: 409
      });
    }
    const matchingSubjects = this.credentialStore
      .listSubjects({ includeArchived: true })
      .filter(
        (candidate) =>
          normalizeMainlandChinaPhone(candidate.phoneNumber ?? "") === normalizedPhone
      );
    if (
      matchingSubjects.length !== 1 ||
      matchingSubjects[0]?.id !== input.subjectId
    ) {
      throw new GatewayError({
        code: "phone_identity_conflict",
        message: "The registered phone does not map to one unique Subject.",
        httpStatus: 409
      });
    }
    const prefix = extractUnifiedClientKeyPrefix(input.unifiedKey);
    const key = prefix ? this.unifiedKeyStore.getUnifiedClientKeyByPrefix(prefix) : null;
    const now = this.now();
    if (
      !key ||
      key.subjectId !== input.subjectId ||
      verifyUnifiedClientKeyToken(input.unifiedKey, key, now)
    ) {
      throw new GatewayError({
        code: "account_migration_required",
        message: "The current unified key cannot be recovered.",
        httpStatus: 409
      });
    }
    this.requireRuntimeBundle(key, now, false);
    this.requireActiveInternalAccount(input.subjectId, now);
    return this.store.preparePhoneAuthIdentity(this.identityPreparation({
      ...input, key, now
    }));
  }

  /** Build encrypted enrollment before a new Subject's atomic store commit. */
  identityPreparation(input: PreparePhoneAuthInput & {
    key: UnifiedClientKeyRecord;
    now: Date;
  }): PreparePhoneAuthIdentityInput {
    const normalizedPhone = normalizeMainlandChinaPhone(input.phone);
    const { key, now } = input;
    if (!normalizedPhone || key.subjectId !== input.subjectId ||
        verifyUnifiedClientKeyToken(input.unifiedKey, key, now)) {
      throw invalidRequest();
    }
    const existingMedevidenceOrigin = normalizeBaseUrl(
      metadataString(key.metadata, "medevidence_base_url")
    );
    const phoneHash = phoneLookupHash(
      normalizedPhone,
      this.requiredPhoneLookupSecret()
    );
    return {
      phoneHash,
      phoneCiphertext: encryptSecret(
        normalizedPhone,
        requiredSecret(this.phoneEncryptionSecret, "phone encryption")
      ),
      subjectId: input.subjectId,
      unifiedKeyId: key.id,
      unifiedKeyTokenCiphertext: encryptSecret(
        input.unifiedKey,
        requiredSecret(this.unifiedKeyRecoverySecret, "unified key recovery")
      ),
      unifiedKeyMetadata: {
        ...(key.metadata ?? {}),
        medevidence_base_url:
          existingMedevidenceOrigin ?? phoneAuthLegacyMedevidenceOrigin
      },
      backingAllowedPublicModels: [...desktopPublicModelIds],
      requestId: input.requestId,
      now
    };
  }

  setIdentityState(
    subjectId: string,
    state: "active" | "disabled",
    requestId: string
  ): PhoneAuthIdentity | null {
    const identity = this.store.getPhoneAuthIdentityBySubjectId(subjectId);
    if (!identity) {
      return null;
    }
    return this.store.setPhoneAuthIdentityState(identity.phoneHash, state, {
      requestId,
      action: "identity_state",
      phoneHash: identity.phoneHash,
      subjectId,
      sessionId: null,
      authMethod: null,
      outcome: "ok",
      reasonCode: state,
      now: this.now()
    });
  }

  async desktopLogin(input: PhoneAuthLoginInput, upstream?: import("../upstream-v2-client.js").UpstreamV2Client | null) {
    const now = this.now();
    if (!this.pilot || !verifiedUntil(input, this.pilot.publicKey, now)) return this.login(input);
    this.assertLoginEnabled();
    const identity = this.store.getPhoneAuthIdentityByPhoneHash(this.phoneHash(input.phone));
    if (!identity || identity.state !== "active" || !this.pilot.subjects.has(identity.subjectId)) return this.login(input);
    const candidate = this.store.getDeviceCandidate(identity.subjectId, now);
    if (!candidate) return this.login(input);
    // Do not hold a SQLite write transaction across the MedEvidence readiness check.
    if (!upstream?.prepareDeviceCheck) throw phoneAuthUnavailable();
    try { await upstream.prepareDeviceCheck(candidate); }
    catch { throw phoneAuthUnavailable(); }
    return this.login(input, candidate);
  }

  login(input: PhoneAuthLoginInput, prepared?: DeviceCandidate): PhoneAuthResult<PhoneAuthTokenResponse> {
    this.assertLoginEnabled();
    const now = this.now();
    const phoneHash = this.phoneHash(input.phone);
    const identity = this.store.getPhoneAuthIdentityByPhoneHash(phoneHash);
    if (!identity) {
      throw phoneNotRegistered();
    }
    if (identity.state !== "active") {
      throw identityError(phoneLoginDisabled(), { subjectId: identity.subjectId, stage: "account_readiness" });
    }
    const account = this.requireReadyAccountForIdentity(identity, now);

    const session: PhoneAuthSession = {
      id: `phas_${randomUUID().replaceAll("-", "")}`,
      subjectId: identity.subjectId,
      phoneHash,
      deviceId: input.deviceId,
      client: "medevidence-desktop",
      authMethod: "transition_phone_only",
      state: "active",
      absoluteExpiresAt: addSeconds(now, this.sessionAbsoluteSeconds),
      revokedAt: null,
      createdAt: now,
      updatedAt: now
    };
    const refresh = issuePhoneAuthRefreshToken();
    const refreshExpiresAt = minDate(
      addSeconds(now, this.refreshIdleSeconds),
      session.absoluteExpiresAt
    );
    const observation = input.observation && {
      intent: input.observation.intent,
      operationId: input.observation.operationId,
      proofBinding: deviceProof(input.observation.secret),
      grantTtlMs: this.observation?.subjects.has(identity.subjectId) ? this.observation.grantTtlMs : undefined,
      now: this.now
    };
    const created = this.store.createPhoneAuthSession({
      observation,
      pilot: this.pilot && {
        prepared,
        selected: this.pilot.subjects.has(identity.subjectId),
        grantTtlMs: this.pilot.grantTtlMs,
        verifiedUntil: verifiedUntil(input, this.pilot.publicKey, now)
      },
      session,
      refreshToken: {
        id: `phrt_${randomUUID().replaceAll("-", "")}`,
        sessionId: session.id,
        prefix: refresh.prefix,
        hash: refresh.hash,
        generation: 0,
        state: "active",
        expiresAt: refreshExpiresAt,
        rotatedAt: null,
        createdAt: now
      },
      requestId: input.requestId
    });
    const response = this.tokenResponse(created, refresh.token, minDate(refreshExpiresAt, created.absoluteExpiresAt), now);
    if (created.deviceObserved) response.device_observed = true;
    return phoneResult(response, created, account.phone);
  }

  refresh(input: PhoneAuthRefreshInput): PhoneAuthResult<PhoneAuthTokenResponse> {
    this.assertLoginEnabled();
    if (!/^rft_[A-Za-z0-9_-]{64}$/u.test(input.refreshToken)) {
      throw refreshTokenInvalid();
    }
    const now = this.now();
    const replacement = issuePhoneAuthRefreshToken();
    const replacementExpiresAt = addSeconds(now, this.refreshIdleSeconds);
    const result = this.store.rotatePhoneAuthRefreshToken({
      refreshTokenHash: hashPhoneAuthRefreshToken(input.refreshToken),
      deviceId: input.deviceId,
      replacement: {
        id: `phrt_${randomUUID().replaceAll("-", "")}`,
        prefix: replacement.prefix,
        hash: replacement.hash,
        state: "active",
        expiresAt: replacementExpiresAt,
        rotatedAt: null,
        createdAt: now
      },
      requestId: input.requestId,
      now
    });
    if (result.status !== "ok") {
      throw refreshTokenInvalid();
    }
    let account: ReadyAccount;
    try {
      const identity = this.store.getPhoneAuthIdentityByPhoneHash(
        result.session.phoneHash
      );
      if (!identity || identity.subjectId !== result.session.subjectId) {
        throw accountDisabled();
      }
      account = this.requireReadyAccountForIdentity(identity, now);
    } catch (error) {
      this.revokeAfterFailedRefresh(result.session, input.requestId, now);
      throw identityError(error, { subjectId: result.session.subjectId, sessionId: result.session.id, stage: "account_readiness" });
    }
    const expiresAt = minDate(replacementExpiresAt, result.session.absoluteExpiresAt);
    return phoneResult(this.tokenResponse(result.session, replacement.token, expiresAt, now), result.session, account.phone);
  }

  authenticateAccessToken(
    token: string,
    allowRevokedSession = false
  ): PhoneAuthAccessContext {
    this.assertLoginEnabled();
    const payload = this.verifyAccessToken(token);
    const session = this.store.getPhoneAuthSession(payload.sid);
    const now = this.now();
    if (
      !session ||
      session.subjectId !== payload.sub ||
      session.authMethod !== payload.auth_method ||
      session.absoluteExpiresAt.getTime() <= now.getTime() ||
      (!allowRevokedSession && session.state !== "active")
    ) {
      throw accessTokenInvalid();
    }
    return { session, subjectId: session.subjectId };
  }

  logout(token: string, requestId: string): IdentityAuditFacts {
    const context = this.authenticateAccessToken(token, true);
    this.store.revokePhoneAuthSession(context.session.id, {
      requestId,
      action: "logout",
      phoneHash: context.session.phoneHash,
      subjectId: context.session.subjectId,
      sessionId: context.session.id,
      authMethod: context.session.authMethod,
      outcome: "ok",
      reasonCode: "logout",
      now: this.now()
    });
    return { subjectId: context.subjectId, sessionId: context.session.id, stage: "response" };
  }

  deviceStatus(token: string) {
    const { session } = this.authenticateAccessToken(token);
    const status = this.store.getPhoneDeviceStatus(session.id, this.now());
    if (!status) throw accessTokenInvalid();
    const { active, rolling, limits } = status.usage;
    return {
      mode: status.enforced ? "enforce" : "observe", expires_at: new Date(status.expiresAt).toISOString(), active, rolling,
      [status.enforced ? "limits" : "simulation"]: limits && { max_active: limits.maxActive, max_rolling: limits.maxRolling,
        over_active: active > limits.maxActive, over_rolling: rolling > limits.maxRolling }
    };
  }

  logoutDevice(token: string, secret: string, requestId: string): IdentityAuditFacts {
    const { session } = this.authenticateAccessToken(token);
    if (!this.store.logoutPhoneDevice(session.id, deviceProof(secret), requestId, this.now)) throw accessTokenInvalid();
    return { subjectId: session.subjectId, sessionId: session.id, stage: "response" };
  }

  bootstrap(token: string) {
    const context = this.authenticateAccessToken(token);
    const account = this.requireReadyAccountForSession(context.session, this.now());
    const resolver = this.store.issuePhoneDeviceResolver(context.session.id, account.unifiedKey.id, this.now());
    let unifiedKey: string;
    try { unifiedKey = resolver?.key ?? this.recoverUnifiedKey(account.unifiedKey); }
    catch (error) { throw identityError(error, { subjectId: context.subjectId, sessionId: context.session.id,
      resolvedPhone: account.phone, stage: "credential_recovery" }); }
    return phoneResult({
      contract_version: 1,
      subject: { id: context.subjectId, state: "active" as const },
      unified_key: {
        key: unifiedKey,
        key_prefix: resolver ? resolver.key.slice(0, 18) : `${unifiedClientKeyTokenPrefix}${account.unifiedKey.prefix}`,
        expires_at: resolver ? new Date(resolver.expiresAt).toISOString() : account.unifiedKey.expiresAt.toISOString()
      },
      resolver_url: `${this.publicGatewayBaseUrl}/gateway/unified-keys/resolve`,
      account_url: `${this.publicGatewayBaseUrl}/gateway/account/v1/current`
    }, context.session, account.phone);
  }

  accountCurrent(token: string) {
    const context = this.authenticateAccessToken(token);
    const account = this.requireReadyAccountForSession(context.session, this.now());
    return phoneResult({
      subject: { id: context.subjectId, state: "active" as const },
      identity: {
        kind: "internal" as const,
        plan_id: account.planId,
        period_end: account.periodEnd?.toISOString() ?? null
      },
      token_wallet: null,
      image_credits: null,
      capabilities: account.capabilities
    }, context.session, account.phone);
  }

  private tokenResponse(
    session: PhoneAuthSession,
    refreshToken: string,
    refreshExpiresAt: Date,
    now: Date
  ): PhoneAuthTokenResponse {
    return {
      status: "authenticated",
      auth_method: session.authMethod,
      token_type: "Bearer",
      access_token: this.signAccessToken(session, now),
      expires_in_seconds: this.accessTtlSeconds,
      refresh_token: refreshToken,
      refresh_idle_expires_in_seconds: Math.max(
        0,
        Math.floor((refreshExpiresAt.getTime() - now.getTime()) / 1000)
      ),
      session_absolute_expires_at: session.absoluteExpiresAt.toISOString(),
      subject: { id: session.subjectId, state: "active" }
    };
  }

  private signAccessToken(session: PhoneAuthSession, now: Date): string {
    if (!this.privateKey || !this.activeKid) {
      throw phoneAuthUnavailable();
    }
    const issuedAt = Math.floor(now.getTime() / 1000);
    const header = encodeJwtPart({ alg: "EdDSA", kid: this.activeKid, typ: "JWT" });
    const payload = encodeJwtPart({
      iss: this.issuer,
      aud: this.audience,
      sub: session.subjectId,
      sid: session.id,
      auth_method: session.authMethod,
      credential_class: "desktop",
      nbf: issuedAt,
      iat: issuedAt,
      exp: issuedAt + this.accessTtlSeconds,
      jti: `phat_${randomUUID().replaceAll("-", "")}`
    } satisfies AccessTokenPayload);
    const signingInput = `${header}.${payload}`;
    const signature = sign(null, Buffer.from(signingInput), this.privateKey).toString(
      "base64url"
    );
    return `${signingInput}.${signature}`;
  }

  private verifyAccessToken(token: string): AccessTokenPayload {
    if (!this.publicKey || !this.activeKid || token.length > 4_096) {
      throw accessTokenInvalid();
    }
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw accessTokenInvalid();
    }
    let header: unknown;
    let payload: unknown;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
      payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    } catch {
      throw accessTokenInvalid();
    }
    if (
      !isRecord(header) ||
      header.alg !== "EdDSA" ||
      header.kid !== this.activeKid ||
      header.typ !== "JWT" ||
      !verify(
        null,
        Buffer.from(`${parts[0]}.${parts[1]}`),
        this.publicKey,
        Buffer.from(parts[2]!, "base64url")
      ) ||
      !isAccessTokenPayload(payload, this.issuer, this.audience)
    ) {
      throw accessTokenInvalid();
    }
    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    if (payload.exp <= nowSeconds) {
      throw new GatewayError({
        code: "access_token_expired",
        message: "The access token has expired.",
        httpStatus: 401
      });
    }
    if (
      payload.nbf > nowSeconds + 60 ||
      payload.nbf !== payload.iat ||
      payload.iat > nowSeconds + 60 ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat !== this.accessTtlSeconds
    ) {
      throw accessTokenInvalid();
    }
    return payload;
  }

  private requireReadyAccountForSession(
    session: PhoneAuthSession,
    now: Date
  ): ReadyAccount {
    try {
      const identity = this.store.getPhoneAuthIdentityByPhoneHash(session.phoneHash);
      if (!identity || identity.subjectId !== session.subjectId) {
        throw accountDisabled();
      }
      if (identity.state !== "active") {
        throw phoneLoginDisabled();
      }
      return this.requireReadyAccountForIdentity(identity, now);
    } catch (error) {
      throw identityError(error, { subjectId: session.subjectId, sessionId: session.id, stage: "account_readiness" });
    }
  }

  private requireReadyAccountForIdentity(
    identity: PhoneAuthIdentity,
    now: Date
  ): ReadyAccount {
    const subject = this.credentialStore.getSubject(identity.subjectId);
    if (!subject || subject.state !== "active") {
      throw identityError(accountDisabled(), { subjectId: identity.subjectId, stage: "account_readiness" });
    }
    const normalizedPhone = normalizeMainlandChinaPhone(
      subject.phoneNumber ?? ""
    );
    if (
      !normalizedPhone ||
      phoneLookupHash(normalizedPhone, this.requiredPhoneLookupSecret()) !==
        identity.phoneHash
    ) {
      throw identityError(accountMigrationRequired(), { subjectId: identity.subjectId, stage: "account_readiness" });
    }
    const matchingSubjects = this.credentialStore
      .listSubjects({ includeArchived: true })
      .filter(
        (candidate) =>
          normalizeMainlandChinaPhone(candidate.phoneNumber ?? "") ===
          normalizedPhone
      );
    if (
      matchingSubjects.length !== 1 ||
      matchingSubjects[0]?.id !== identity.subjectId
    ) {
      throw identityError(phoneIdentityConflict(), { subjectId: identity.subjectId, resolvedPhone: normalizedPhone,
        reasonCode: "phone_multiple_subjects", stage: "account_readiness" });
    }
    const unifiedKey = this.store.getPhoneAuthUnifiedKey(identity.unifiedKeyId);
    if (
      !unifiedKey ||
      unifiedKey.subjectId !== identity.subjectId ||
      unifiedKey.revokedAt ||
      unifiedKey.expiresAt.getTime() <= now.getTime() ||
      !unifiedKey.isCurrent ||
      unifiedKey.credentialClass !== "desktop" ||
      !unifiedKey.tokenCiphertext
    ) {
      throw identityError(accountMigrationRequired(), { subjectId: identity.subjectId, resolvedPhone: normalizedPhone, stage: "account_readiness" });
    }
    try {
      this.requireRuntimeBundle(unifiedKey, now, true);
      const entitlement = this.requireActiveInternalAccount(identity.subjectId, now);
      return { phone: normalizedPhone, unifiedKey, planId: entitlement.planId,
        periodEnd: entitlement.periodEnd, capabilities: entitlement.capabilities };
    } catch (error) {
      throw identityError(error, { subjectId: identity.subjectId, resolvedPhone: normalizedPhone, stage: "account_readiness" });
    }
  }

  private requireActiveInternalAccount(subjectId: string, now: Date) {
    const access = this.entitlementStore.entitlementAccessForSubject(subjectId, now);
    if (
      access.status !== "active" ||
      !access.plan ||
      !access.entitlement.scopeAllowlist.includes("code") ||
      !access.entitlement.featurePolicySnapshot.capabilities.includes("chat")
    ) {
      throw new GatewayError({
        code: "capability_not_allowed",
        message: "The internal plan does not allow chat.",
        httpStatus: 403
      });
    }
    return {
      planId: access.plan.id,
      periodEnd: access.entitlement.periodEnd,
      capabilities: [...access.entitlement.featurePolicySnapshot.capabilities]
    };
  }

  private requireRuntimeBundle(
    unifiedKey: UnifiedClientKeyRecord,
    now: Date,
    requireDesktopClass: boolean
  ): void {
    const credential = this.credentialStore.getAccessCredentialByPrefix(
      unifiedKey.codexCredentialPrefix
    );
    const allowedPublicModelsReady =
      credential?.allowedPublicModels?.some(id => normalizePublicModelId(id) === "medcode") ||
      (!requireDesktopClass && credential?.allowedPublicModels === null);
    const medevidenceBaseUrl = normalizeBaseUrl(
      metadataString(unifiedKey.metadata, "medevidence_base_url")
    );
    const medevidenceOriginReady =
      isApprovedMedevidenceOrigin(medevidenceBaseUrl) ||
      (!requireDesktopClass && medevidenceBaseUrl === null);
    if (
      !credential ||
      credential.id !== unifiedKey.codexCredentialId ||
      credential.subjectId !== unifiedKey.subjectId ||
      credential.scope !== "code" ||
      !allowedPublicModelsReady ||
      (requireDesktopClass && credential.credentialClass !== "desktop") ||
      checkAccessCredentialState(credential, now) ||
      !unifiedKey.medevidenceKeyPrefix ||
      !medevidenceOriginReady
    ) {
      throw accountMigrationRequired();
    }
    try {
      const secret = requiredSecret(
        this.apiKeyEncryptionSecret,
        "API key encryption"
      );
      const backingToken = decryptSecret(unifiedKey.codexKeyCiphertext, secret);
      const medevidenceToken = decryptSecret(
        unifiedKey.medevidenceKeyCiphertext,
        secret
      );
      if (
        !medevidenceToken ||
        verifyAccessCredentialToken(backingToken, credential, now)
      ) {
        throw accountMigrationRequired();
      }
    } catch (error) {
      if (error instanceof GatewayError) {
        throw error;
      }
      throw accountMigrationRequired();
    }
  }

  private recoverUnifiedKey(record: UnifiedClientKeyRecord): string {
    if (!record.tokenCiphertext) {
      throw accountMigrationRequired();
    }
    let token: string;
    try {
      token = decryptSecret(
        record.tokenCiphertext,
        requiredSecret(this.unifiedKeyRecoverySecret, "unified key recovery")
      );
    } catch {
      throw accountMigrationRequired();
    }
    if (verifyUnifiedClientKeyToken(token, record, this.now())) {
      throw accountMigrationRequired();
    }
    return token;
  }

  private revokeAfterFailedRefresh(
    session: PhoneAuthSession,
    requestId: string,
    now: Date
  ): void {
    this.store.revokePhoneAuthSession(session.id, {
      requestId,
      action: "refresh",
      phoneHash: session.phoneHash,
      subjectId: session.subjectId,
      sessionId: session.id,
      authMethod: session.authMethod,
      outcome: "error",
      reasonCode: "account_not_ready",
      now
    });
  }

  private requiredPhoneLookupSecret(): string {
    return requiredSecret(this.phoneLookupSecret, "phone lookup");
  }

  private assertRuntimeConfigured(): void {
    if (
      !this.privateKey ||
      !this.publicKey ||
      !this.activeKid ||
      !this.issuer ||
      !this.audience
    ) {
      throw new Error("Phone auth JWT configuration is incomplete.");
    }
    this.requiredPhoneLookupSecret();
    requiredSecret(this.phoneEncryptionSecret, "phone encryption");
    requiredSecret(this.unifiedKeyRecoverySecret, "unified key recovery");
    requiredSecret(this.apiKeyEncryptionSecret, "API key encryption");
  }

  private assertLoginEnabled(): void {
    if (this.mode !== "transition") {
      throw phoneAuthUnavailable();
    }
    this.assertRuntimeConfigured();
  }
}

function encodeJwtPart(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function isAccessTokenPayload(
  value: unknown,
  issuer: string,
  audience: string
): value is AccessTokenPayload {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.iss === issuer &&
    value.aud === audience &&
    typeof value.sub === "string" &&
    value.sub.length > 0 &&
    typeof value.sid === "string" &&
    value.sid.length > 0 &&
    value.auth_method === "transition_phone_only" &&
    value.credential_class === "desktop" &&
    Number.isInteger(value.nbf) &&
    Number.isInteger(value.iat) &&
    Number.isInteger(value.exp) &&
    typeof value.jti === "string" &&
    value.jti.length > 0
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addSeconds(value: Date, seconds: number): Date {
  return new Date(value.getTime() + seconds * 1_000);
}

function minDate(left: Date, right: Date): Date {
  return left.getTime() <= right.getTime() ? left : right;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function requiredSecret(value: string | null, name: string): string {
  if (!value || value.length < 32) {
    throw new GatewayError({
      code: "service_unavailable",
      message: `Phone auth ${name} secret is not configured.`,
      httpStatus: 503
    });
  }
  return value;
}

function normalizeRequiredBaseUrl(value: string): string {
  const normalized = value.replace(/\/+$/u, "");
  const url = new URL(normalized);
  if (url.protocol !== "https:" || url.pathname !== "/") {
    throw new Error("Phone auth public Gateway base URL must be an HTTPS origin.");
  }
  if (normalized !== phoneAuthGatewayOrigin) {
    throw new Error(`Phone auth origin must be ${phoneAuthGatewayOrigin}.`);
  }
  return normalized;
}

function metadataString(
  metadata: Record<string, unknown> | null,
  key: string
): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeBaseUrl(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function resolvePhoneAuthMode(value: string | undefined): PhoneAuthMode {
  const mode = value?.trim() || "disabled";
  if (mode === "disabled" || mode === "transition") {
    return mode;
  }
  throw new Error(
    "GATEWAY_PHONE_AUTH_MODE must be disabled or transition; SMS is outside this implementation."
  );
}

function boundedPositiveIntegerEnv(
  value: string | undefined,
  fallback: number,
  maximum: number,
  name: string
): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  if (!/^[1-9][0-9]*$/u.test(value.trim())) {
    throw new Error(`${name} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new Error(`${name} must be at most ${maximum}.`);
  }
  return parsed;
}

function invalidRequest(): GatewayError {
  return new GatewayError({
    code: "invalid_request",
    message: "Request does not match contract version 1.",
    httpStatus: 400
  });
}

function phoneNotRegistered(): GatewayError {
  return new GatewayError({
    code: "phone_not_registered",
    message: "This phone is not enabled for internal access.",
    httpStatus: 403
  });
}

function phoneLoginDisabled(): GatewayError {
  return new GatewayError({
    code: "phone_login_disabled",
    message: "Phone login is disabled for this identity.",
    httpStatus: 403
  });
}

function accountDisabled(): GatewayError {
  return new GatewayError({
    code: "account_disabled",
    message: "This internal account is disabled.",
    httpStatus: 403
  });
}

function phoneIdentityConflict(): GatewayError {
  return new GatewayError({
    code: "phone_identity_conflict",
    message: "The registered phone does not map to one unique Subject.",
    httpStatus: 409
  });
}

function accountMigrationRequired(): GatewayError {
  return new GatewayError({
    code: "account_migration_required",
    message: "The internal account runtime key is not recoverable.",
    httpStatus: 409
  });
}

function accessTokenInvalid(): GatewayError {
  return new GatewayError({
    code: "access_token_invalid",
    message: "The access token or Session is invalid.",
    httpStatus: 401
  });
}

function refreshTokenInvalid(): GatewayError {
  return new GatewayError({
    code: "refresh_token_invalid",
    message: "The refresh session is invalid.",
    httpStatus: 401
  });
}

function phoneAuthUnavailable(): GatewayError {
  return new GatewayError({
    code: "service_unavailable",
    message: "Phone authentication is not enabled.",
    httpStatus: 503
  });
}
