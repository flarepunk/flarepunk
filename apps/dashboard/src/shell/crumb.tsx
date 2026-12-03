import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const CrumbContext = createContext<{ label: string | null; setLabel: (label: string | null) => void } | null>(null);

export function CrumbProvider({ children }: { children: ReactNode }) {
  const [label, setLabel] = useState<string | null>(null);
  return <CrumbContext.Provider value={{ label, setLabel }}>{children}</CrumbContext.Provider>;
}

export function useCrumb(): string | null {
  return useContext(CrumbContext)?.label ?? null;
}

export function recordLabel(name: string, service: string): string {
  return `${name} (${service})`;
}

export function useRecordCrumb(label: string | null) {
  const setLabel = useContext(CrumbContext)?.setLabel;
  useEffect(() => {
    if (!setLabel) return;
    setLabel(label);
    return () => setLabel(null);
  }, [label, setLabel]);
}
