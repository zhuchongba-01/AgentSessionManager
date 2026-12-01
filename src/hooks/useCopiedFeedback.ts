import { useCallback, useEffect, useRef, useState } from "react";

export function useCopiedFeedback(scope?: string) {
  const [copiedFor, setCopiedFor] = useState<{
    scope?: string;
    attempt: number;
  } | null>(null);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      attemptRef.current += 1;
      clearTimer();
    },
    [clearTimer, scope],
  );

  const confirmCopy = useCallback(
    async (write: () => boolean | Promise<boolean>) => {
      const attempt = ++attemptRef.current;
      clearTimer();
      setCopiedFor(null);
      if (
        (await write()) &&
        attempt === attemptRef.current &&
        scopeRef.current === scope
      ) {
        setCopiedFor({ scope, attempt });
        timerRef.current = setTimeout(() => {
          setCopiedFor(null);
          timerRef.current = null;
        }, 1500);
      }
    },
    [clearTimer, scope],
  );

  return {
    copied:
      copiedFor !== null &&
      copiedFor.scope === scope &&
      copiedFor.attempt === attemptRef.current,
    confirmCopy,
  };
}
