# Flarepunk

Flarepunk groups a person's Cloudflare resources into Projects and lets people and agents operate on them with guardrails Cloudflare does not provide.

## Language

### Installation and setup

**Account**:
The Cloudflare account an Installation belongs to. One Installation serves one Account, and switching Accounts means signing in again and choosing the other one.
_Avoid_: Organization, tenant, team

**Runtime**:
The Worker in the user's own Cloudflare account that holds that user's Projects and Cloudflare grant. The dashboard, the CLI and agents all talk to it, and Flarepunk's own servers touch it only during first connect. The interface calls it *your backend*.
_Avoid_: instance, node, server

**Installation**:
One Runtime, the MCP front door in front of it, and the D1 database and KV namespace it uses. Created either by first connect or by the CLI.
_Avoid_: deployment, environment, tenant

**Installation marker**:
The value that proves a database, namespace or Worker already belongs to one Installation, so setup can reuse it instead of overwriting it.
_Avoid_: tag, label, stamp

**First connect**:
The one-time flow that creates an Installation and hands it the user's Cloudflare grant. After it, the dashboard talks to the Runtime directly.
_Avoid_: onboarding, signup, login

**Provisioner**:
The stateless service that performs first connect. It creates the resources, hands over the grant, and keeps nothing.
_Avoid_: installer, setup service, cloud

**Owner**:
The one Cloudflare user an Installation belongs to. Every sign-in is checked against this user, and there is nobody else.
_Avoid_: admin, user, member

### Cloudflare access

**Connection**:
One Cloudflare OAuth grant, held by the Runtime and shared by that Installation's dashboard and agents. It is a refresh token that rotates on every use, plus the access token it was last exchanged for.
_Avoid_: link, session, integration

**Session**:
A dashboard's hold on a Runtime: a short-lived bearer token kept in memory while the tab is open, renewed by the Runtime, and restored after a reload by the device key the browser remembered.
_Avoid_: cookie, login

### Projects and resources

**Project**:
A first-class, named grouping of Resources within a single Account. Has a mode of production or preview.
_Avoid_: App, workspace, script (a script is one Worker, not a Project)

**Resource**:
A Cloudflare object (D1, KV, R2, queue, Worker) attached to a Project.
_Avoid_: Binding (a binding is how a Worker references a Resource), asset

**Organization**:
A grouping of Projects with more than one person in it. Future: an Installation today has one Owner and no sharing.
_Avoid_: Team, workspace, tenant

### Agents

**Runtime MCP**:
The `/mcp` endpoint on a Runtime, and the stdio MCP the CLI serves from it.
_Avoid_: Remote MCP, hosted MCP

**MCP front door**:
The `flarepunk-mcp` Worker in the user's account that forwards agent requests to the Runtime over a service binding, so an MCP client holds one URL. It has no storage and no token of its own.
_Avoid_: MCP server, MCP proxy

**MCP relay**:
The opt-in hop at `mcp.flarepunk.com/<account>/mcp` that forwards agent requests to an Installation's MCP front door and keeps nothing. Implemented in `apps/cloud/src/relay.ts`, and served by Flarepunk's front door; a self-hosted front door adds the route itself.
_Avoid_: Hosted MCP, proxy, gateway
