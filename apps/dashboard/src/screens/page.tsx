import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Text } from "@cloudflare/kumo/components/text";
import type { ReactNode } from "react";

export function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <LayerCard className="flex flex-col gap-4 p-6">
      <Text variant="heading" size="lg" as="h1">
        {title}
      </Text>
      {children}
    </LayerCard>
  );
}

export function ErrorText({ children }: { children: string }) {
  if (!children) return null;
  return <Text variant="error">{children}</Text>;
}
