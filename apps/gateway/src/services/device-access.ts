import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { GatewayError, toGatewayError, type CredentialClass } from "@codex-gateway/core";
import type { DeviceAccess, SqliteGatewayStore } from "@codex-gateway/store-sqlite";
import type { GatewayRequestContext } from "../http/context.js";
import { applyPrivateResponseHeaders } from "../desktop-version-gate.js";

function deviceToken(request: FastifyRequest) {
  return /^Bearer (cgd_[rgm]_[0-9a-f]{64})$/i.exec(request.headers.authorization ?? "")?.[1];
}

function rejectShared(): never {
  throw new GatewayError({ code: "client_upgrade_required", httpStatus: 426,
    message: "Sign in again using a device-enabled Desktop version." });
}

export class DesktopDevices {
  constructor(private readonly store: SqliteGatewayStore, private readonly now: () => Date) {}

  requireLegacy(subject: string, kind?: CredentialClass) {
    if (kind !== "service" && this.store.deviceAccess.rateKey(subject)) rejectShared();
  }

  authenticate(request: FastifyRequest, provider: GatewayRequestContext["provider"],
    upstreamAccount: GatewayRequestContext["upstreamAccount"], legacy: () => GatewayRequestContext | GatewayError) {
    try {
      const token = deviceToken(request);
      if (!token) {
        const result = legacy();
        if (result instanceof GatewayError || result.credential.credentialClass === "service") return result;
        const check = () => this.requireLegacy(result.subject.id, result.credential.credentialClass);
        check();
        result.admitModel = check;
        return result;
      }
      const device = this.store.deviceAccess.lookup(token, "gateway", this.now());
      const key = this.store.getPhoneAuthUnifiedKey(device.keyId);
      const credential = key && this.store.getAccessCredentialByPrefix(key.codexCredentialPrefix);
      const subject = this.store.getSubject(device.subjectId);
      if (!credential || credential.id !== device.credentialId || !subject) rejectShared();
      return {
        subject, provider, upstreamAccount, scope: credential.scope,
        grantId: device.grantId, rateKey: device.rateKey, devicePrefix: token.slice(0, 18),
        admitModel: () => this.store.deviceAccess.admit(device, this.now),
        credential: {
          id: credential.id, prefix: credential.prefix, label: credential.label,
          credentialClass: "desktop", allowedPublicModels: credential.allowedPublicModels,
          expiresAt: new Date(device.expiresAt),
          rate: device.paid ? { ...credential.rate, concurrentRequests: 4 } : credential.rate
        }
      } satisfies GatewayRequestContext;
    } catch (err) { return toGatewayError(err); }
  }

  resolver(token: string) {
    if (!token.startsWith("cgd_")) return;
    const device = this.store.deviceAccess.lookup(token, "resolve", this.now());
    const record = this.store.getPhoneAuthUnifiedKey(device.keyId);
    if (!record) rejectShared();
    return { record, device };
  }

  resolve(access: DeviceAccess) {
    return this.store.deviceAccess.resolve(access, this.now());
  }

  registerMedEvidence(app: FastifyInstance, secret: string) {
    const expected = Buffer.from("Bearer " + secret);
    for (const action of ["validate", "admit"] as const) {
      app.post<{ Body: { token?: string; principal_id?: string; call_id?: string } }>(
        "/gateway/internal/devices/" + action,
        { config: { public: true, skipRateLimit: true, skipObservation: true }, bodyLimit: 1024 },
        async (request, reply) => {
          applyPrivateResponseHeaders(reply);
          const auth = Buffer.from(request.headers.authorization ?? "");
          if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply.code(401).send();
          const { token, principal_id: principal, call_id: call } = request.body ?? {};
          if (action === "admit" && (typeof call !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(call))) {
            return reply.code(400).send();
          }
          const access = this.store.deviceAccess;
          if (typeof principal === "string" && principal && token === undefined) {
            if (!access.legacyAllowed(principal)) return reply.code(403).send({ error_code: "device_required" });
            return { valid: true, principal_id: principal };
          }
          if (typeof token !== "string" || principal !== undefined) return reply.code(400).send();
          try {
            const device = access.lookup(token, "medevidence", this.now());
            if (action === "admit") access.admit(device, this.now, call);
            return { valid: true, principal_id: device.v2UserId, api_key_id: device.v2KeyId, key_prefix: device.v2Prefix };
          } catch (err) {
            const error = toGatewayError(err);
            // HTTP 401 is reserved for invalid service authentication.
            const status = error.httpStatus === 409 || error.httpStatus === 401 ? 403 : error.httpStatus;
            return reply.code(status).send({ error_code: error.code });
          }
        });
    }
  }
}
