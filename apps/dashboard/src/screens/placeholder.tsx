import { Page } from "./page.tsx";

export function Placeholder({ path }: { path: string }) {
  const label = path.slice(1);
  return (
    <Page title={`${label[0]?.toUpperCase() ?? ""}${label.slice(1)}`}>
      <p className="text-kumo-subtle">No live Cloudflare state is stored for this view.</p>
    </Page>
  );
}
