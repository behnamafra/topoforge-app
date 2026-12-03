import { useState, useCallback } from 'react';

export function useHistory(maxSteps = 30) {
  const [past, setPast] = useState([]);
  const [future, setFuture] = useState([]);

  const pushState = useCallback(
    (snapshot) => {
      setPast((prev) => {
        const next = [...prev, snapshot];
        return next.length > maxSteps ? next.slice(next.length - maxSteps) : next;
      });
      setFuture([]);
    },
    [maxSteps]
  );

  const undo = useCallback((currentSnapshot) => {
    let previous = null;
    setPast((prev) => {
      if (prev.length === 0) return prev;
      previous = prev[prev.length - 1];
      return prev.slice(0, -1);
    });
    if (previous) {
      setFuture((prev) => [currentSnapshot, ...prev]);
    }
    return previous;
  }, []);

  const redo = useCallback((currentSnapshot) => {
    let next = null;
    setFuture((prev) => {
      if (prev.length === 0) return prev;
      next = prev[0];
      return prev.slice(1);
    });
    if (next) {
      setPast((prev) => [...prev, currentSnapshot]);
    }
    return next;
  }, []);

  const clearHistory = useCallback(() => {
    setPast([]);
    setFuture([]);
  }, []);

  return {
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    pushState,
    undo,
    redo,
    clearHistory
  };
}
