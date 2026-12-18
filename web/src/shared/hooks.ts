import { useCallback, useEffect, useRef, useState } from "react";

export type AsyncState<T> =
  | { status: "loading"; data?: T; error?: undefined }
  | { status: "success"; data: T; error?: undefined }
  | { status: "error"; data?: T; error: unknown };

/**
 * Load data, keep the last good result while reloading (no flash of
 * skeleton on refresh), and expose `reload` for retry buttons.
 */
export function useAsync<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: unknown[],
  { keepDataOnChange = false }: { keepDataOnChange?: boolean } = {},
) {
  const [state, setState] = useState<AsyncState<T>>({ status: "loading" });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const lastDeps = useRef<unknown[] | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    // A reload of the same request keeps what is on screen while it loads
    // (and if it fails). A different request (another claim, another
    // workshop) must not show the previous answer as if it were this one's.
    const same = lastDeps.current !== null && lastDeps.current.length === deps.length
      && deps.every((d, i) => Object.is(d, lastDeps.current![i]));
    lastDeps.current = deps;
    const keep = same || keepDataOnChange;
    setState((s) => ({ status: "loading", data: keep ? s.data : undefined }));
    loadRef.current(ctl.signal).then(
      (data) => { if (!ctl.signal.aborted) setState({ status: "success", data }); },
      (error) => {
        if (ctl.signal.aborted || (error as Error)?.name === "AbortError") return;
        setState((s) => ({ status: "error", data: s.data, error }));
      },
    );
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const setData = useCallback((data: T) => setState({ status: "success", data }), []);
  return { ...state, reload, setData };
}

/**
 * useState that survives reloads and failed requests: drafts live in
 * session/local storage until the action succeeds and they are cleared.
 */
export function useStoredState<T>(key: string, initial: T, storage: "session" | "local" = "session") {
  const store = () => (storage === "local" ? window.localStorage : window.sessionStorage);
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = store().getItem(key);
      return raw ? (JSON.parse(raw) as T) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try { store().setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, value]);
  const clear = useCallback(() => {
    try { store().removeItem(key); } catch { /* ignore */ }
    setValue(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return [value, setValue, clear] as const;
}

/** Read/write a few query-string params (deep links, queue position). */
export function useQueryParams<K extends string>(keys: readonly K[]) {
  const read = () => {
    const p = new URLSearchParams(window.location.search);
    return Object.fromEntries(keys.map((k) => [k, p.get(k) ?? ""])) as Record<K, string>;
  };
  const [params, setParams] = useState(read);
  useEffect(() => {
    const onPop = () => setParams(read());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const update = useCallback((patch: Partial<Record<K, string>>, mode: "push" | "replace" = "replace") => {
    setParams((cur) => {
      const nextParams = { ...cur, ...patch };
      const p = new URLSearchParams(window.location.search);
      for (const [k, v] of Object.entries(nextParams)) {
        if (v) p.set(k, v as string); else p.delete(k);
      }
      const url = `${window.location.pathname}${p.toString() ? `?${p}` : ""}`;
      if (mode === "push") window.history.pushState(null, "", url);
      else window.history.replaceState(null, "", url);
      return nextParams;
    });
  }, []);
  return [params, update] as const;
}
