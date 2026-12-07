import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ResourceBrowser } from "./resource-browser";

test("column-based resources render a single responsive row with its selector, native link and column content", () => {
  const html = renderToString(
    <ResourceBrowser
      title="Variables"
      description="Manage variables"
      label="Variables and secrets"
      variant="table"
      columns={["Name", "Kind"]}
      rows={[
        {
          key: "region",
          attrs: { "data-variable": "region" },
          name: "REGION",
          search: "REGION",
          meta: "Organization",
          state: "Available",
          columns: [{ key: "kind", content: "Variable" }],
          detail: null,
        },
      ]}
      blockers={[]}
      empty={null}
      initial={null}
      selectionQuery="scope=org"
    />,
  );

  expect(html).toContain("Manage variables");
  expect(html).toMatch(/<div[^>]*role="table"[^>]*aria-label="Variables and secrets"/);
  expect(html).toMatch(/<div[^>]*role="columnheader"[^>]*>Kind<\/div>/);
  expect(html.match(/data-variable="region"/g)).toHaveLength(1);
  expect(html.match(/data-select-item="region"/g)).toHaveLength(1);
  expect(html).toContain('href="?scope=org&amp;item=region"');
  expect(html.match(/>Variable<\//g)).toHaveLength(1);
});

test("filtered resource browsers preserve their page header description", () => {
  const html = renderToString(
    <ResourceBrowser
      title="Tools (MCP servers)"
      description="External MCP servers your agents can call inside sandboxes."
      label="Tools"
      variant="grid"
      filters={[{ key: "connected", label: "Connected" }]}
      rows={[]}
      blockers={[]}
      empty={null}
      initial={null}
    />,
  );

  expect(html).toContain("External MCP servers your agents can call inside sandboxes.");
});
