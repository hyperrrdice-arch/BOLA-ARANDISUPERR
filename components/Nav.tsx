import { Suspense } from "react";
import Link from "next/link";
import NavClient, {
  BottomNavClient,
  BottomNavStatic,
  CariTimClient,
  CariTimStatic,
  NavStatic,
} from "./NavClient";

export function Wordmark() {
  return (
    <Link
      href="/"
      aria-label="Arandi Bola — beranda"
      className="arandi-brand"
    >
      <svg aria-hidden="true" width="34" height="36" viewBox="0 0 34 36" fill="currentColor">
        <path d="M1 29 15 3h7L8 29zM13 29l4-7h8l-5-10 4-7 10 24z" />
        <path d="M11 32h19l-2 3H9z" />
      </svg>
      <span>Arandi<span className="arandi-brand-sport">Bola</span></span>
    </Link>
  );
}

export function TopBar({ denganCari = true }: { denganCari?: boolean }) {
  return (
    <>
      <header className="arandi-top">
        <div className="shell-x mx-auto flex w-full max-w-[1200px] items-center gap-5 py-1.5 md:gap-9">
          <Wordmark />
          <Suspense fallback={<NavStatic />}>
            <NavClient />
          </Suspense>
          {denganCari && (
            <Suspense fallback={<CariTimStatic />}>
              <CariTimClient />
            </Suspense>
          )}
        </div>
      </header>
      <Suspense fallback={<BottomNavStatic />}>
        <BottomNavClient />
      </Suspense>
    </>
  );
}
