import { useEffect, useRef } from "react";
import { FilePlus2, Search, Sparkles } from "lucide-react";
import { Logo } from "@shared/ui";
import { useQueryParams } from "@shared/hooks";
import { FileWizard } from "./FileWizard";
import { Tracker } from "./Tracker";
import { Assistant } from "./Assistant";

export type View = "file" | "chat" | "track";
const VIEWS: { key: View; label: string; short: string; icon: typeof FilePlus2 }[] = [
  { key: "file", label: "File a claim", short: "File", icon: FilePlus2 },
  { key: "chat", label: "Describe it", short: "Describe", icon: Sparkles },
  { key: "track", label: "Track a claim", short: "Track", icon: Search },
];

/** Remembered so a deep link (?view=track&claim=CL-0117) can open the tracker
 *  without putting the policy number (the second factor) in the URL. */
export interface TrackTarget { claimId: string; policyNo: string }
export const TRACK_KEY = "cd.customer.track";

export function App() {
  const [params, setParams] = useQueryParams(["view", "claim"] as const);
  const view: View = (VIEWS.some((v) => v.key === params.view) ? params.view : "file") as View;
  const mainRef = useRef<HTMLElement>(null);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    mainRef.current?.focus();
    window.scrollTo({ top: 0 });
  }, [view]);

  const go = (v: View, claim = "") => setParams({ view: v === "file" ? "" : v, claim }, "push");

  const openTracker = (target: TrackTarget) => {
    sessionStorage.setItem(TRACK_KEY, JSON.stringify(target));
    go("track", target.claimId);
  };

  return (
    <div className="c-shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="c-top">
        <Logo sub="Car claims" />
        <nav className="c-tabs" aria-label="Customer portal">
          {VIEWS.map(({ key, label, icon: Icon }) => (
            <button key={key} type="button" className="c-tab" aria-current={view === key ? "page" : undefined} onClick={() => go(key)}>
              <Icon size={18} aria-hidden /> {label}
            </button>
          ))}
        </nav>
      </header>

      <main id="main" ref={mainRef} tabIndex={-1} className="c-main">
        {view === "file" && <FileWizard onTrack={openTracker} />}
        {view === "chat" && <Assistant onTrack={openTracker} onUseForm={() => go("file")} />}
        {view === "track" && <Tracker claimParam={params.claim} onFileNew={() => go("file")} />}
      </main>

      <nav className="c-bottom" aria-label="Customer portal">
        {VIEWS.map(({ key, short, icon: Icon }) => (
          <button key={key} type="button" aria-current={view === key ? "page" : undefined} onClick={() => go(key)}>
            <Icon size={22} aria-hidden />
            <span>{short}</span>
          </button>
        ))}
      </nav>
      <footer className="c-foot">ClaimDesk demo · synthetic data · a person is always one call away</footer>
    </div>
  );
}
