import type { ComponentType } from "react";
import type { Kind } from "../model.ts";
import { GenericPane } from "./generic.tsx";
import type { ServicePaneProps } from "./shared.tsx";
import { D1Pane } from "./d1.tsx";
import { KvPane } from "./kv.tsx";
import { R2Pane } from "./r2.tsx";
import { ObjectPane } from "./object.tsx";
import { HyperdrivePane } from "./hyperdrive.tsx";
import { AnalyticsPane } from "./analytics.tsx";
import { QueuePane } from "./queue.tsx";
import { WorkflowPane } from "./workflow.tsx";
import { PipelinePane } from "./pipeline.tsx";
import { AiPane } from "./ai.tsx";
import { GatewayPane } from "./gateway.tsx";
import { VectorPane } from "./vector.tsx";
import { BrowserPane } from "./browser.tsx";
import { EmailPane } from "./email.tsx";
import { ImagesPane } from "./images.tsx";

const panes: Partial<Record<Kind, ComponentType<ServicePaneProps>>> = {
  d1: D1Pane,
  kv: KvPane,
  r2: R2Pane,
  object: ObjectPane,
  hyperdrive: HyperdrivePane,
  analytics: AnalyticsPane,
  queue: QueuePane,
  workflow: WorkflowPane,
  pipeline: PipelinePane,
  ai: AiPane,
  gateway: GatewayPane,
  vector: VectorPane,
  browser: BrowserPane,
  email: EmailPane,
  images: ImagesPane,
};

export function servicePaneFor(kind: Kind): ComponentType<ServicePaneProps> {
  return panes[kind] ?? GenericPane;
}

