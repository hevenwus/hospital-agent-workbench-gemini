"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import {
  claimDoctorPasscode,
  createPatientSession,
  getAuthStatus,
  loginDoctor,
  logoutSession,
  setApiAuthToken,
} from "@/lib/api";
import type { AuthStatus, UserRole } from "@/lib/types";

interface AuthState {
  token: string | null;
  role: UserRole | null;
  userId: string | null;
  authStatus: AuthStatus | null;
  loadingStatus: boolean;
  refreshStatus: () => Promise<void>;
  claimDoctor: (doctorId: string, passcode: string) => Promise<void>;
  signInDoctor: (doctorId: string, passcode: string) => Promise<void>;
  signInPatient: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  // Keep Bearer token strictly in React memory (never persisted to localStorage/sessionStorage)
  const [token, setToken] = useState<string | null>(null);
  const [role, setRole] = useState<UserRole | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);

  useEffect(() => {
    setApiAuthToken(token);
  }, [token]);

  const refreshStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const status = await getAuthStatus();
      setAuthStatus(status);
    } catch {
      /* ignore if backend temporarily unreachable */
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  const signInPatient = useCallback(async () => {
    try {
      const res = await createPatientSession();
      setApiAuthToken(res.access_token);
      setToken(res.access_token);
      setRole(res.role);
      setUserId(res.user_id);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    void signInPatient();
  }, [refreshStatus, signInPatient]);

  const claimDoctor = useCallback(
    async (doctorId: string, passcode: string) => {
      const res = await claimDoctorPasscode(doctorId, passcode);
      setApiAuthToken(res.access_token);
      setToken(res.access_token);
      setRole(res.role);
      setUserId(res.user_id);
      await refreshStatus();
    },
    [refreshStatus]
  );

  const signInDoctor = useCallback(
    async (doctorId: string, passcode: string) => {
      const res = await loginDoctor(doctorId, passcode);
      setApiAuthToken(res.access_token);
      setToken(res.access_token);
      setRole(res.role);
      setUserId(res.user_id);
    },
    []
  );

  const signOut = useCallback(async () => {
    const currentToken = token;
    if (currentToken) {
      await logoutSession(currentToken).catch(() => {});
    }
    setApiAuthToken(null);
    setToken(null);
    setRole(null);
    setUserId(null);
    await signInPatient();
  }, [token, signInPatient]);

  return (
    <AuthContext.Provider
      value={{
        token,
        role,
        userId,
        authStatus,
        loadingStatus,
        refreshStatus,
        claimDoctor,
        signInDoctor,
        signInPatient,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}
