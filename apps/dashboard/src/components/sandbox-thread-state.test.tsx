import { expect, test } from "bun:test";
import { useContext } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import {
  SandboxThreadStateProvider,
  ThreadStateContext,
  ThreadStateSetterContext,
  useThreadSandboxStatus,
} from "./sandbox-thread-state";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("live changes update readers without rerendering the setter or unrelated status readers", async () => {
  let setLive: React.ContextType<typeof ThreadStateSetterContext> = null;
  const renders = { reader: 0, setter: 0, status: 0 };

  function Setter() {
    setLive = useContext(ThreadStateSetterContext);
    renders.setter++;
    return null;
  }

  function Reader() {
    const live = useContext(ThreadStateContext);
    renders.reader++;
    return <span>{live?.statusMessage}</span>;
  }

  function Status() {
    const status = useThreadSandboxStatus("starting");
    renders.status++;
    return <output>{status}</output>;
  }

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <SandboxThreadStateProvider>
        <Setter />
        <Reader />
        <Status />
      </SandboxThreadStateProvider>,
    );
  });
  const live = {
    status: "ready",
    hasLiveStatus: true,
    idlePaused: false,
    statusMessage: "Ready",
    turnRunning: false,
  } as const;
  await act(async () => setLive?.(live));
  await act(async () => setLive?.({ ...live, statusMessage: "Updated" }));
  expect(renders).toEqual({ reader: 3, setter: 1, status: 2 });
  expect(renderer.root.findByType("span").children).toEqual(["Updated"]);
  expect(renderer.root.findByType("output").children).toEqual(["ready"]);
  await act(async () => renderer.unmount());
});
