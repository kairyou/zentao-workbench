import { createContext } from "react";

export const OpenIdRequest = createContext<{
  requested: boolean;
  acknowledge: (requested: boolean) => void;
} | null>(null);
