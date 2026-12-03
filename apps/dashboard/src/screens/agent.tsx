import { Page } from "./page.tsx";

export function Agent() {
  return (
    <Page title="Agent">
      <p>
        Use <code>flarepunk mcp</code>, or POST /mcp on your runtime. Tools are the MCP operations in the contract. Prompts are not sent here.
      </p>
    </Page>
  );
}
