import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

const REQUIRED_LOGO_CLICKS = 30;
const CLICK_WINDOW_MS = 4500;

interface AdminAccessContextValue {
  isOpen: boolean;
  closeAdmin: () => void;
  handleLogoClick: (e?: React.MouseEvent) => void;
}

const AdminAccessContext = createContext<AdminAccessContextValue>({
  isOpen: false,
  closeAdmin: () => {},
  handleLogoClick: () => {},
});

export function AdminAccessProvider({ children }: { children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const clickCountRef = useRef(0);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const closeAdmin = useCallback(() => {
    setIsOpen(false);
  }, []);

  const handleLogoClick = useCallback((e?: React.MouseEvent) => {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }

    const nextCount = clickCountRef.current + 1;

    if (nextCount >= REQUIRED_LOGO_CLICKS) {
      e?.preventDefault();
      clickCountRef.current = 0;
      setIsOpen(true);
      return;
    }

    clickCountRef.current = nextCount;
    resetTimerRef.current = window.setTimeout(() => {
      clickCountRef.current = 0;
      resetTimerRef.current = null;
    }, CLICK_WINDOW_MS);
  }, []);

  return (
    <AdminAccessContext.Provider value={{ isOpen, closeAdmin, handleLogoClick }}>
      {children}
    </AdminAccessContext.Provider>
  );
}

export function useAdminAccess() {
  return useContext(AdminAccessContext);
}
