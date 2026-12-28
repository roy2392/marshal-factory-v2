"use client";

import { createContext, type ReactNode, use } from "react";

// Selected by the running web service, not by the Next.js build environment.
const Azure = createContext(false);

export function PlatformProvider({ azure, children }: { azure: boolean; children: ReactNode }) {
  return <Azure value={azure}>{children}</Azure>;
}

export function useAzure() {
  return use(Azure);
}
