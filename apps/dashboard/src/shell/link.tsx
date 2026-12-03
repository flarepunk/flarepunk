import { LinkProvider, type LinkComponentProps } from "@cloudflare/kumo/utils";
import { createContext, forwardRef, useContext, type ReactNode } from "react";

const NavigateContext = createContext<(href: string) => void>(() => {});

export function NavigateProvider({ go, children }: { go: (href: string) => void; children: ReactNode }) {
  return (
    <NavigateContext.Provider value={go}>
      <LinkProvider component={AppLink}>{children}</LinkProvider>
    </NavigateContext.Provider>
  );
}

export function useNavigate(): (href: string) => void {
  return useContext(NavigateContext);
}

export const AppLink = forwardRef<HTMLAnchorElement, LinkComponentProps>(function AppLink({ href, to, onClick, target, ...props }, ref) {
  const go = useContext(NavigateContext);
  const destination = href || to || "";
  return (
    <a
      ref={ref}
      href={destination || undefined}
      target={target}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !destination || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (target === "_blank" || destination.startsWith("http")) return;
        event.preventDefault();
        go(destination);
      }}
      {...props}
    />
  );
});
