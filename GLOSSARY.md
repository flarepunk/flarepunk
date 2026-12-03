# Flarepunk

Flarepunk groups a person's Cloudflare resources into Projects and lets people and agents operate on them with guardrails Cloudflare does not provide.

## Language

**Account**:
A Flarepunk user with an internal id. Stores the email once, refreshed from Cloudflare at sign-in, and is linked to one Cloudflare user id; everything else references the Account id, never the email. Owns Connections and belongs to Organizations.
_Avoid_: User (ambiguous with Cloudflare user), member

**Organization**:
The tenant boundary: the catalog of Projects and Resources an Account sees. Created automatically the first time an Account signs in; members and invites come later.
_Avoid_: Team, workspace, tenant

**Connection**:
One Cloudflare OAuth grant for one (Cloudflare user, Cloudflare account) pair, owned by the Account that authorised it. Holds the refresh token; shared by the dashboard and the hosted MCP.
_Avoid_: Link, session, integration

**Project**:
A first-class, named grouping of Resources within a single Cloudflare account, belonging to an Organization. Has a mode of production or preview.
_Avoid_: App, workspace, script (a script is one Worker, not a Project)

**Resource**:
A Cloudflare object (D1, KV, R2, queue, Worker) attached to a Project. Belongs to at most one Project per Connection.
_Avoid_: Binding (a binding is how a Worker references a Resource), asset

**Hosted MCP**:
The MCP endpoint served by cloud, authorised via Flarepunk's own OAuth with Cloudflare as federated login.
_Avoid_: Remote MCP

**Runtime MCP**:
The stdio/`/mcp` endpoint on a customer's self-hosted runtime, available after `init`.
_Avoid_: Local MCP
