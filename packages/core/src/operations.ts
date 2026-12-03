import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

export const CONTRACT_VERSION = 1;
export const CONTRACT_HEADER = "x-flarepunk-contract";

export const scopes = ["read", "write", "destructive"] as const;
export type Scope = (typeof scopes)[number];

export const roles = ["owner", "operator", "viewer"] as const;
export type Role = (typeof roles)[number];

export const resourceKinds = ["worker", "d1", "r2", "kv", "queue", "dns"] as const;
export const settingKeys = ["dashboard_name", "project_switch", "user_name"] as const;

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  workers: z.array(z.string()),
});

export const resourceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.enum(resourceKinds),
  cloudflareId: z.string(),
  label: z.string().nullable(),
  createdAt: z.string(),
});

export const feedSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.string(),
  summary: z.string(),
  createdAt: z.string(),
});

export const memberSchema = z.object({
  subject: z.string(),
  role: z.enum(roles),
  createdAt: z.string(),
});

const empty = z.object({}).strict();

function defineOperation<const N extends string, I extends z.ZodType, O extends z.ZodType>(operation: {
  name: N;
  description: string;
  version: 1;
  method: "GET" | "POST" | "DELETE";
  path: string;
  scope: Scope;
  mcp: boolean;
  input: I;
  output: O;
}) {
  if (!/^[a-z]+\.[a-z]+$/.test(operation.name)) {
    throw new Error(`invalid operation name: ${operation.name}`);
  }
  return operation;
}

export const operations = [
  defineOperation({
    name: "projects.list",
    description: "List projects in this account",
    version: 1,
    method: "GET",
    path: "/v1/projects",
    scope: "read",
    mcp: true,
    input: empty,
    output: z.object({ projects: z.array(projectSchema) }),
  }),
  defineOperation({
    name: "projects.get",
    description: "Get one project",
    version: 1,
    method: "GET",
    path: "/v1/projects/:id",
    scope: "read",
    mcp: true,
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ project: projectSchema }),
  }),
  defineOperation({
    name: "projects.create",
    description: "Create a project record",
    version: 1,
    method: "POST",
    path: "/v1/projects",
    scope: "write",
    mcp: true,
    input: z.object({ name: z.string().trim().min(1).max(80) }).strict(),
    output: z.object({ project: projectSchema }),
  }),
  defineOperation({
    name: "projects.update",
    description: "Rename a project without changing attached Workers",
    version: 1,
    method: "POST",
    path: "/v1/projects/:id",
    scope: "write",
    mcp: true,
    input: z
      .object({
        id: z.string().min(1),
        name: z
          .string()
          .trim()
          .min(1)
          .max(32)
          .regex(/^[A-Za-z0-9]+$/),
      })
      .strict(),
    output: z.object({ project: projectSchema }),
  }),
  defineOperation({
    name: "projects.delete",
    description: "Delete a project record without deleting Cloudflare resources",
    version: 1,
    method: "DELETE",
    path: "/v1/projects/:id",
    scope: "destructive",
    mcp: false,
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  }),
  defineOperation({
    name: "resources.list",
    description: "List resource ids attached to a project",
    version: 1,
    method: "GET",
    path: "/v1/projects/:id/resources",
    scope: "read",
    mcp: true,
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ resources: z.array(resourceSchema) }),
  }),
  defineOperation({
    name: "resources.attach",
    description: "Attach a Cloudflare resource id to a project",
    version: 1,
    method: "POST",
    path: "/v1/projects/:id/resources",
    scope: "write",
    mcp: true,
    input: z
      .object({
        id: z.string().min(1),
        kind: z.enum(resourceKinds),
        cloudflareId: z.string().trim().min(1).max(256),
        label: z.string().trim().max(80).optional(),
      })
      .strict(),
    output: z.object({ resource: resourceSchema }),
  }),
  defineOperation({
    name: "resources.import",
    description: "Import Worker script ids from Cloudflare into a project",
    version: 1,
    method: "POST",
    path: "/v1/projects/:id/resources/import",
    scope: "write",
    mcp: true,
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ resources: z.array(resourceSchema) }),
  }),
  defineOperation({
    name: "resources.detach",
    description: "Detach a Cloudflare resource id from a project",
    version: 1,
    method: "POST",
    path: "/v1/projects/:id/resources/detach",
    scope: "write",
    mcp: true,
    input: z
      .object({
        id: z.string().min(1),
        kind: z.enum(resourceKinds),
        cloudflareId: z.string().trim().min(1).max(256),
      })
      .strict(),
    output: z.object({ ok: z.literal(true) }),
  }),
  defineOperation({
    name: "feed.list",
    description: "List project feed events",
    version: 1,
    method: "GET",
    path: "/v1/projects/:id/feed",
    scope: "read",
    mcp: true,
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ events: z.array(feedSchema) }),
  }),
  defineOperation({
    name: "database.tables",
    description: "List table names in an attached D1 database",
    version: 1,
    method: "POST",
    path: "/v1/database/tables",
    scope: "read",
    mcp: false,
    input: z.object({ projectId: z.string().min(1), cloudflareId: z.string().min(1) }).strict(),
    output: z.object({ tables: z.array(z.string()) }),
  }),
  defineOperation({
    name: "database.view",
    description: "Read a single database view by slug",
    version: 1,
    method: "POST",
    path: "/v1/database/view",
    scope: "read",
    mcp: false,
    input: z.object({ slug: z.string().min(1) }).strict(),
    output: z.object({
      resource: z.object({
        id: z.string(),
        projectId: z.string(),
        cloudflareId: z.string(),
        label: z.string().nullable(),
      }),
      tables: z.array(z.string()),
      table: z.string().nullable(),
      fields: z.array(
        z.object({
          name: z.string(),
          type: z.enum(["text", "number", "date"]),
        }),
      ),
      rows: z.array(
        z.object({
          rowid: z.number(),
          cells: z.array(z.union([z.string(), z.number(), z.null()])),
        }),
      ),
    }),
  }),
  defineOperation({
    name: "members.list",
    description: "List runtime members",
    version: 1,
    method: "GET",
    path: "/v1/members",
    scope: "read",
    mcp: false,
    input: empty,
    output: z.object({ members: z.array(memberSchema) }),
  }),
  defineOperation({
    name: "members.grant",
    description: "Grant a runtime role",
    version: 1,
    method: "POST",
    path: "/v1/members",
    scope: "write",
    mcp: false,
    input: z.object({ subject: z.string().trim().min(1).max(320), role: z.enum(roles) }).strict(),
    output: z.object({ member: memberSchema }),
  }),
  defineOperation({
    name: "settings.get",
    description: "Read one Flarepunk setting",
    version: 1,
    method: "GET",
    path: "/v1/settings/:key",
    scope: "read",
    mcp: false,
    input: z.object({ key: z.enum(settingKeys) }).strict(),
    output: z.object({ key: z.enum(settingKeys), value: z.string().nullable() }),
  }),
  defineOperation({
    name: "settings.put",
    description: "Write one Flarepunk setting",
    version: 1,
    method: "POST",
    path: "/v1/settings",
    scope: "write",
    mcp: false,
    input: z.object({ key: z.enum(settingKeys), value: z.string().max(4000) }).strict(),
    output: z.object({ key: z.enum(settingKeys), value: z.string() }),
  }),
] as const;

export type Operation = (typeof operations)[number];
export type OperationName = Operation["name"];

export type InputOf<N extends OperationName> = z.infer<Extract<Operation, { name: N }>["input"]>;
export type OutputOf<N extends OperationName> = z.infer<Extract<Operation, { name: N }>["output"]>;

export function operationByName(name: string): Operation | undefined {
  return operations.find((operation) => operation.name === name);
}

export function matchPath(template: string, pathname: string): Record<string, string> | null {
  const expected = template.split("/").filter(Boolean);
  const actual = pathname.split("/").filter(Boolean);
  if (expected.length !== actual.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < expected.length; i += 1) {
    const part = expected[i];
    if (!part) return null;
    if (part.startsWith(":")) params[part.slice(1)] = decodeURIComponent(actual[i] ?? "");
    else if (part !== actual[i]) return null;
  }
  return params;
}

export function matchOperation(method: string, pathname: string): { operation: Operation; params: Record<string, string> } | null {
  for (const operation of operations) {
    if (operation.method !== method) continue;
    const params = matchPath(operation.path, pathname);
    if (params) return { operation, params };
  }
  return null;
}

export function allows(role: Role, scope: Scope): boolean {
  if (role === "owner") return true;
  if (role === "operator") return scope !== "destructive";
  return scope === "read";
}

export function mcpTools() {
  return operations
    .filter((operation) => operation.mcp)
    .map((operation) => ({
      name: operation.name,
      description: operation.description,
      inputSchema: zodToJsonSchema(operation.input, { target: "openApi3" }),
    }));
}

export function pathParamNames(path: string): string[] {
  return path
    .split("/")
    .filter((part) => part.startsWith(":"))
    .map((part) => part.slice(1));
}
