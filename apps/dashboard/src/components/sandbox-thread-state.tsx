"use client";

import type { SandboxStatus } from "@armada/core";
import { createContext, type Dispatch, type ReactNode, type SetStateAction, useContext, useState } from "react";

export type LiveThreadState = {
  status: SandboxStatus;
  idlePaused: boolean;
  statusMessage: string | null;
  hasLiveStatus: boolean;
  turnRunning: boolean;
};

export const ThreadStateContext = createContext<LiveThreadState | null>(null);
export const ThreadStateSetterContext = createContext<Dispatch<SetStateAction<LiveThreadState | null>> | null>(null);
const ThreadSandboxStatusContext = createContext<SandboxStatus | null>(null);

export function SandboxThreadStateProvider({ children }: { children: ReactNode }) {
  const [live, setLive] = useState<LiveThreadState | null>(null);
  return (
    <ThreadStateSetterContext.Provider value={setLive}>
      <ThreadStateContext.Provider value={live}>
        <ThreadSandboxStatusContext.Provider value={live?.hasLiveStatus ? live.status : null}>
          {children}
        </ThreadSandboxStatusContext.Provider>
      </ThreadStateContext.Provider>
    </ThreadStateSetterContext.Provider>
  );
}

export function useThreadSandboxStatus(initialStatus: SandboxStatus) {
  return useContext(ThreadSandboxStatusContext) ?? initialStatus;
}
