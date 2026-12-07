import { type AgentDefault, CREDENTIAL_KINDS, type CredentialReader, parseCredentialValue } from "./credentials.ts";
import { encryptSecret } from "./crypto.ts";
import type { CredentialKind, CredentialScope, MemberRole } from "./database.types.ts";
import type { GitHubConnectionStore } from "./github.ts";
import { memberEmailPattern } from "./member-email.ts";
import { VaultError } from "./vault-error.ts";

export interface OrgSummary {
  id: string;
  name: string;
  role: MemberRole;
}

export interface MemberInfo {
  userId: string;
  email: string | null;
  role: MemberRole;
  createdAt: string;
}

/** What is stored, never the value. An org boat key has no row of its own, so no date. */
export interface CredentialInfo {
  id?: string;
  name?: string;
  isDefault?: boolean;
  canMakePrivate?: boolean;
  shareQuotaWithOrg?: boolean;
  maxAgents?: number | null;
  modelLimits?: Record<string, number>;
  modelCounts?: Record<string, { runningAgents: number; waitingAgents: number }>;
  runningAgents?: number;
  /** A live turn is currently waiting for a structured provider rate-limit retry. */
  rateLimited?: boolean;
  waitingAgents?: number;
  status?: string;
  expiresAt?: string | null;
  updatedAt?: string;
  version?: number;
  kind: CredentialKind;
  createdAt: string | null;
}

export interface OrgCredentials extends OrgSummary {
  credentials: CredentialInfo[];
}

/**
 * Orgs, members and credentials with full access: the service role. It is not row level
 * security that decides who may do what here, so every function below checks the caller first.
 * Only the server holds one of these; the CLI reaches it through the control API.
 */
export interface AccountMutation {
  expectedVersion?: number;
  expiresAt?: string | null;
  maxAgents?: number | null;
  model?: string;
  action: "set" | "rename" | "default" | "remove" | "limits";
  scope: CredentialScope;
  org?: string;
  id?: string;
  name?: string;
  kind?: CredentialKind;
  value?: string;
}
export type AccountVisibility = "org" | "personal";

export interface AccountVisibilityInput {
  id: string;
  visibility: AccountVisibility;
  org: string;
}

export interface AccountVisibilityResult {
  account: CredentialInfo;
  scope: CredentialScope;
  orgId?: string;
}

export interface VaultStore extends CredentialReader, GitHubConnectionStore {
  setAgentDefault?(userId: string, value: AgentDefault, orgId?: string): Promise<void>;
  setAccountVisibility?(userId: string, input: AccountVisibilityInput): Promise<AccountVisibilityResult>;
  setAccountTeamVisibility?(
    userId: string,
    accountId: string,
    shareQuotaWithOrg: boolean,
  ): Promise<{ accountId: string; shareQuotaWithOrg: boolean }>;
  mutateAccount?(
    userId: string,
    input: AccountMutation,
    valueEnc?: Uint8Array,
    encryptionKey?: string,
  ): Promise<CredentialInfo>;

  /** Inserts the org and its first admin together. This is the one way an org is created. */
  createOrg(name: string, adminUserId: string): Promise<{ id: string; name: string }>;
  memberships(userId: string): Promise<OrgSummary[]>;
  findUserByEmail(email: string): Promise<{ id: string; email: string } | null>;
  listMembers(orgId: string): Promise<MemberInfo[]>;
  /** False when the user is already a member. */
  addMember(orgId: string, userId: string, role: MemberRole): Promise<boolean>;
  setMemberRole(orgId: string, userId: string, role: MemberRole): Promise<boolean>;
  removeMember(orgId: string, userId: string): Promise<boolean>;
  upsertCredential(
    scope: CredentialScope,
    ownerId: string,
    kind: CredentialKind,
    valueEnc: Uint8Array,
    actorId?: string,
    encryptionKey?: string,
  ): Promise<void>;
  deleteCredential(scope: CredentialScope, ownerId: string, kind: CredentialKind): Promise<boolean>;
  listCredentials(scope: CredentialScope, ownerId: string, viewerId?: string): Promise<CredentialInfo[]>;
  /** Null clears the key. */
  setOrgBoatKey(orgId: string, valueEnc: Uint8Array | null): Promise<void>;
  hasOrgBoatKey(orgId: string): Promise<boolean>;
  orgProviderPresence(userId: string, orgId: string): Promise<{ boat: boolean; modal: boolean } | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseOrgName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 120) throw new VaultError("invalid", "An org name is 1 to 120 characters.");
  return name;
}

/** Anyone signed in can create an org. They become its first admin. Orgs are isolated, and each brings its own keys. */
export async function createOrg(store: VaultStore, userId: string, name: string): Promise<OrgSummary> {
  const created = await store.createOrg(parseOrgName(name), userId);
  return { ...created, role: "admin" };
}

export function listOrgs(store: VaultStore, userId: string): Promise<OrgSummary[]> {
  return store.memberships(userId);
}

/**
 * The org a request is about: named by id or by name, or the only one the caller belongs to.
 * An org the caller is not in is the same answer as an org that does not exist.
 */
export async function resolveOrg(store: VaultStore, userId: string, ref: string | undefined): Promise<OrgSummary> {
  const orgs = await store.memberships(userId);
  if (ref === undefined || ref.trim() === "") {
    const only = orgs[0];
    if (only && orgs.length === 1) return only;
    if (orgs.length === 0) throw new VaultError("not_found", "You are not a member of an org.");
    throw new VaultError("invalid", "Name the org with --org. You belong to more than one.");
  }
  const wanted = ref.trim().toLowerCase();
  const found = orgs.find((org) => (UUID.test(wanted) ? org.id === wanted : org.name.trim().toLowerCase() === wanted));
  if (!found) throw new VaultError("not_found", "You are not a member of that org.");
  return found;
}

async function resolveAdminOrg(store: VaultStore, userId: string, ref: string | undefined): Promise<OrgSummary> {
  const org = await resolveOrg(store, userId, ref);
  if (org.role !== "admin") throw new VaultError("forbidden", "Only an org admin can do that.");
  return org;
}

export async function listMembers(
  store: VaultStore,
  userId: string,
  ref: string | undefined,
): Promise<{ org: OrgSummary; members: MemberInfo[] }> {
  const org = await resolveOrg(store, userId, ref);
  return { org, members: await store.listMembers(org.id) };
}

/** Adds someone who has already signed in to Armada. There are no pending invitations. */
export async function addMember(
  store: VaultStore,
  userId: string,
  input: { org: string | undefined; email: string; role: MemberRole },
): Promise<MemberInfo> {
  const org = await resolveAdminOrg(store, userId, input.org);
  const target = await findMember(store, input.email);
  if (!(await store.addMember(org.id, target.id, input.role))) {
    throw new VaultError("conflict", `${target.email} is already a member.`);
  }
  const member = (await store.listMembers(org.id)).find((candidate) => candidate.userId === target.id);
  if (!member) throw new VaultError("unavailable", "The member could not be added.");
  return member;
}

export async function setMemberRole(
  store: VaultStore,
  userId: string,
  input: { org: string | undefined; email: string; role: MemberRole },
): Promise<void> {
  const org = await resolveAdminOrg(store, userId, input.org);
  const target = await findMember(store, input.email);
  if (!(await store.setMemberRole(org.id, target.id, input.role))) {
    throw new VaultError("not_found", `${target.email} is not a member.`);
  }
}

export async function removeMember(
  store: VaultStore,
  userId: string,
  input: { org: string | undefined; email: string },
): Promise<void> {
  const org = await resolveAdminOrg(store, userId, input.org);
  const target = await findMember(store, input.email);
  if (!(await store.removeMember(org.id, target.id))) {
    throw new VaultError("not_found", `${target.email} is not a member.`);
  }
}

/** Stricter write admission; legacy sealed connections remain readable by parseCredentialValue. */
function credentialWriteValue(kind: CredentialKind, raw: string): string {
  const value = parseCredentialValue(kind, raw);
  if (kind === "openai" && value.startsWith("{")) {
    const connection = JSON.parse(value);
    if (!Array.isArray(connection.models) || !connection.models.length)
      throw new VaultError("invalid", "Enter at least one deployment or model name for this custom Codex endpoint.");
  }
  return value;
}

type CredentialValidator = (kind: CredentialKind, value: string) => Promise<void>;

/**
 * Stores a credential encrypted. A user credential is the caller's own. An org credential needs an
 * org admin. The org boat.dev key is the org's own column; every other org credential is a row.
 * Setting a kind again replaces it.
 */
export async function setCredential(
  store: VaultStore,
  encryptionKey: string | undefined,
  userId: string,
  input: { scope: CredentialScope; org: string | undefined; kind: CredentialKind; value: string },
  validate?: CredentialValidator,
): Promise<void> {
  const value = credentialWriteValue(input.kind, input.value);
  if (input.scope === "user") {
    await validate?.(input.kind, value);
    await store.upsertCredential(
      "user",
      userId,
      input.kind,
      await encryptSecret(value, encryptionKey),
      userId,
      encryptionKey,
    );
    return;
  }
  const org = await resolveAdminOrg(store, userId, input.org);
  await validate?.(input.kind, value);
  const sealed = await encryptSecret(value, encryptionKey);
  await resolveAdminOrg(store, userId, org.id);
  if (CREDENTIAL_KINDS[input.kind].orgStorage === "org-boat-key") await store.setOrgBoatKey(org.id, sealed);
  else await store.upsertCredential("org", org.id, input.kind, sealed, userId, encryptionKey);
}

export async function removeCredential(
  store: VaultStore,
  userId: string,
  input: { scope: CredentialScope; org: string | undefined; kind: CredentialKind },
): Promise<void> {
  let removed: boolean;
  if (input.scope === "user") {
    removed = await store.deleteCredential("user", userId, input.kind);
  } else {
    const org = await resolveAdminOrg(store, userId, input.org);
    if (CREDENTIAL_KINDS[input.kind].orgStorage === "org-boat-key") {
      removed = await store.hasOrgBoatKey(org.id);
      await store.setOrgBoatKey(org.id, null);
    } else {
      removed = await store.deleteCredential("org", org.id, input.kind);
    }
  }
  if (!removed) throw new VaultError("not_found", "No such credential is stored.");
}

/** The caller's own credentials and those of their orgs (or of the one named). Kinds and dates only. */
export async function listCredentials(
  store: VaultStore,
  userId: string,
  ref: string | undefined,
): Promise<{ user: CredentialInfo[]; orgs: OrgCredentials[]; defaults?: AgentDefault[] }> {
  const orgs = ref === undefined ? await store.memberships(userId) : [await resolveOrg(store, userId, ref)];
  return {
    ...(store.agentDefaults ? { defaults: await store.agentDefaults(userId) } : {}),
    user: (await store.listCredentials("user", userId)).filter((row) => row.status !== "deleted"),
    orgs: await Promise.all(
      orgs.map(async (org) => {
        const rows = await store.listCredentials("org", org.id, org.role === "admin" ? userId : undefined);
        const boat: CredentialInfo[] = (await store.hasOrgBoatKey(org.id)) ? [{ kind: "boat", createdAt: null }] : [];
        return { ...org, credentials: [...boat, ...rows.filter((row) => row.status !== "deleted")] };
      }),
    ),
  };
}

async function findMember(store: VaultStore, email: string): Promise<{ id: string; email: string }> {
  const trimmed = email.trim();
  if (!memberEmailPattern.test(email)) throw new VaultError("invalid", "Give the person's email address.");
  const user = await store.findUserByEmail(trimmed);
  if (!user) {
    throw new VaultError(
      "not_found",
      "No Armada account has that email. The person signs in with 'armada login' first.",
    );
  }
  return user;
}

/** ID mutations are authorized again atomically by the SQL store, including fresh org membership. */
export async function mutateCredentialAccount(
  store: VaultStore,
  key: string | undefined,
  userId: string,
  input: AccountMutation,
  validate?: CredentialValidator,
): Promise<CredentialInfo> {
  if (
    input.maxAgents !== undefined &&
    input.maxAgents !== null &&
    (!Number.isSafeInteger(input.maxAgents) || input.maxAgents < 1)
  )
    throw new VaultError("invalid", "maxAgents must be a positive integer or null for unlimited.");
  if (input.action === "limits" && input.maxAgents === undefined)
    throw new VaultError("invalid", "maxAgents is required.");
  if (input.id !== undefined && !UUID.test(input.id)) throw new VaultError("invalid", "Account id must be a UUID.");
  if (!store.mutateAccount) throw new VaultError("unavailable", "Named accounts are unavailable.");
  if (input.kind !== undefined && CREDENTIAL_KINDS[input.kind].singleton)
    throw new VaultError("invalid", "Provider and registry credentials are singletons.");
  if (input.name !== undefined && (input.name.trim().length < 1 || input.name.trim().length > 120))
    throw new VaultError("invalid", "An account name is 1 to 120 characters.");
  const org = input.scope === "org" ? await resolveAdminOrg(store, userId, input.org) : undefined;
  if (
    input.id &&
    input.action === "set" &&
    (!Number.isSafeInteger(input.expectedVersion) || (input.expectedVersion ?? 0) < 1)
  )
    throw new VaultError("invalid", "expectedVersion is required to rotate an account.");
  if (input.expiresAt != null && !Number.isFinite(Date.parse(input.expiresAt)))
    throw new VaultError("invalid", "expiresAt must be a timestamp.");
  let valueEnc: Uint8Array | undefined;
  if (input.action === "set") {
    if (!input.kind || input.value === undefined) throw new VaultError("invalid", "Kind and value are required.");
    // Do not send a billable request for an inaccessible, stale or wrong-kind rotation.
    // The SQL mutation still rechecks authorization/version atomically after the probe.
    if (input.id) {
      const existing = (await store.listCredentials(input.scope, org?.id ?? userId)).find((row) => row.id === input.id);
      if (!existing || existing.status === "deleted") throw new VaultError("not_found", "Account not found.");
      if (existing.kind !== input.kind) throw new VaultError("invalid", "An account replacement must keep its kind.");
      if (existing.version !== input.expectedVersion)
        throw new VaultError("conflict", "The account revision changed. No secret was overwritten.");
    }
    const value = credentialWriteValue(input.kind, input.value);
    await validate?.(input.kind, value);
    valueEnc = await encryptSecret(value, key);
  }
  return store.mutateAccount(userId, { ...input, ...(org ? { org: org.id } : {}) }, valueEnc, key);
}

export async function setCredentialAccountVisibility(store: VaultStore, userId: string, input: AccountVisibilityInput) {
  if (!UUID.test(input.id)) throw new VaultError("invalid", "Account id must be a UUID.");
  if (input.visibility !== "org" && input.visibility !== "personal") {
    throw new VaultError("invalid", 'Visibility must be "org" or "personal".');
  }
  if (!store.setAccountVisibility) {
    throw new VaultError("unavailable", "Account visibility changes are unavailable.");
  }
  const member = await resolveOrg(store, userId, input.org);
  if (member.role !== "admin") {
    throw new VaultError("forbidden", "Organization admin role required to change account visibility.");
  }
  return store.setAccountVisibility(userId, { ...input, org: member.id });
}
