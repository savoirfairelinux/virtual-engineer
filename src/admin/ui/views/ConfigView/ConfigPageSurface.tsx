import { createContext, useContext } from "react";

const ConfigPageSurfaceContext = createContext(false);

export function ConfigPageSurface({ children, isPage = true }: { children: React.ReactNode; isPage?: boolean }): React.JSX.Element {
  return (
    <ConfigPageSurfaceContext.Provider value={isPage}>
      {children}
    </ConfigPageSurfaceContext.Provider>
  );
}

export function useConfigPageSurface(): boolean {
  return useContext(ConfigPageSurfaceContext);
}