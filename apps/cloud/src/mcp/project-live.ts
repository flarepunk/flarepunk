// ProjectLive: one Durable Object per Organization (idFromName(orgId)). Thin subclass; all logic and tests live in
// project-live-core.ts. RPC methods: notify({ seq, call_id? }) and toolStart({ call_id, tool, actor_label, project_id, at }).
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";
import { ProjectLiveCore } from "./project-live-core.ts";
import type { NotifyInput, ToolStartInput } from "./project-live-core.ts";

export class ProjectLive extends DurableObject<Env> {
  private readonly core: ProjectLiveCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.core = new ProjectLiveCore(ctx, env, {
      createPair: () => {
        const pair = new WebSocketPair();
        return { client: pair[0], server: pair[1] };
      },
    });
    this.core.upgraded = (client) => new Response(null, { status: 101, webSocket: client as unknown as WebSocket });
  }

  override fetch(request: Request): Promise<Response> {
    return this.core.fetch(request);
  }

  notify(input: NotifyInput): Promise<void> {
    return this.core.notify(input);
  }

  toolStart(input: ToolStartInput): Promise<void> {
    return this.core.toolStart(input);
  }

  revalidate(): Promise<void> {
    return this.core.revalidate();
  }

  override webSocketMessage(ws: WebSocket): void {
    this.core.webSocketMessage(ws);
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    this.core.webSocketClose(ws, code);
  }

  override alarm(): Promise<void> {
    return this.core.alarm();
  }
}
