import { expect, test } from "bun:test";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToReadableStream } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { ModelsOverview } from "./model-accounts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("Account search is disabled until the first change can filter the list", async () => {
  const overview = (
    <AppRouterContext.Provider value={{} as AppRouterInstance}>
      <ModelsOverview
        accounts={[
          {
            id: "work",
            name: "Work",
            kind: "openai",
            scope: "user",
            status: "active",
            expiresAt: null,
            updatedAt: "2026-01-01T00:00:00Z",
            version: 1,
            isDefault: true,
          },
        ]}
        orgId="org"
        orgName="Example"
        isAdmin={false}
        usage={Promise.resolve({})}
        budgets={Promise.resolve(null)}
        now={0}
        emptyAction={null}
        teamSubscriptions={{ state: "error", message: "Team subscriptions unavailable" }}
      />
    </AppRouterContext.Provider>
  );
  const html = await new Response(await renderToReadableStream(overview)).text();
  const search = html.match(/<input[^>]*aria-label="Search accounts"[^>]*>/)?.[0];
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(overview);
  });
  try {
    const input = renderer.root.findByProps({ "aria-label": "Search accounts" }).findByType("input");
    expect(input.props.disabled).toBeFalsy();
    expect(renderer.root.findAllByProps({ "data-account": "Work" })).toHaveLength(1);
    await act(async () => {
      input.props.onChange({ target: { value: "no_matching_account" } });
    });
    expect(input.props.value).toBe("no_matching_account");
    expect(renderer.root.findAllByProps({ "data-account": "Work" })).toHaveLength(0);
    expect(renderer.root.findByProps({ children: "Nothing matches" })).toBeDefined();
    expect(search).toContain(' disabled=""');
  } finally {
    await act(async () => renderer.unmount());
  }
});
