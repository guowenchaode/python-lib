import { useCallback, useEffect, useRef, useState } from "react";

const DRAG_CLASSES = ["is-resizing-x", "is-resizing-y"];

/**
 * A px-based panel size persisted in localStorage.
 * `resizeBy` receives a delta along the drag axis and clamps to [min, max].
 */
export function usePanelSize(storageKey, initial, { min, max }) {
  const [size, setSize] = useState(() => {
    try {
      const stored = Number(window.localStorage.getItem(storageKey));
      if (Number.isFinite(stored) && stored >= min && stored <= max) return stored;
    } catch {
      /* localStorage can be unavailable; fall back to the default size */
    }
    return initial;
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(Math.round(size)));
    } catch {
      /* ignore storage failures so resizing keeps working */
    }
  }, [storageKey, size]);

  const resizeBy = useCallback(
    (delta) => setSize((current) => Math.min(max, Math.max(min, current + delta))),
    [min, max],
  );
  const reset = useCallback(() => setSize(initial), [initial]);

  return { size, resizeBy, reset };
}

/**
 * Draggable divider between two panels.
 * `onDelta` is called with the pointer delta along the given axis (px).
 * Double-click restores the default size; arrow keys nudge it by 16px.
 */
export default function Splitter({
  axis = "x",
  onDelta,
  onReset,
  label = "拖动调整面板大小",
  className = "",
}) {
  const onDeltaRef = useRef(onDelta);
  onDeltaRef.current = onDelta;

  useEffect(
    () => () => {
      DRAG_CLASSES.forEach((name) => document.body.classList.remove(name));
    },
    [],
  );

  function handlePointerDown(event) {
    if (event.button !== 0) return;
    event.preventDefault();
    const dragClass = axis === "x" ? "is-resizing-x" : "is-resizing-y";
    let last = axis === "x" ? event.clientX : event.clientY;
    document.body.classList.add(dragClass);

    function handlePointerMove(moveEvent) {
      const current = axis === "x" ? moveEvent.clientX : moveEvent.clientY;
      const delta = current - last;
      if (!delta) return;
      last = current;
      onDeltaRef.current?.(delta);
    }

    function handlePointerUp() {
      document.body.classList.remove(dragClass);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    }

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
  }

  function handleKeyDown(event) {
    const forward = axis === "x" ? "ArrowRight" : "ArrowDown";
    const backward = axis === "x" ? "ArrowLeft" : "ArrowUp";
    if (event.key === forward) {
      event.preventDefault();
      onDelta?.(16);
    } else if (event.key === backward) {
      event.preventDefault();
      onDelta?.(-16);
    }
  }

  return (
    <div
      className={`splitter splitter-${axis} ${className}`.trim()}
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={label}
      title={`${label}（双击恢复默认宽度）`}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
    />
  );
}
