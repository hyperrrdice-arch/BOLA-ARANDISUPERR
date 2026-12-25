import { TopBar } from "../../components/Nav";

export default function TerminalLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="arandi-shell flex min-h-screen flex-col">
      <TopBar />
      <main
        id="main-content"
        className="arandi-main shell-x mx-auto w-full max-w-[1200px] flex-1"
      >
        {children}
      </main>
    </div>
  );
}
