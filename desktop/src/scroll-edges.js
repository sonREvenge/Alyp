import { useLayoutEffect, useRef, useState } from "react";

const closed = { start: false, end: false };

export function useScrollEdges(contentKey, horizontal = false, onMeasure) {
  const viewport = useRef(null);
  const [edges, setEdges] = useState(closed);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) {
      setEdges(closed);
      return;
    }
    function update() {
      const [offset, size, extent] = horizontal
        ? [element.scrollLeft, element.clientWidth, element.scrollWidth]
        : [element.scrollTop, element.clientHeight, element.scrollHeight];
      const start = offset > 1;
      const end = offset + size < extent - 1;
      onMeasure?.(offset, size, extent);
      setEdges((previous) =>
        previous.start === start && previous.end === end
          ? previous
          : { start, end },
      );
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    if (!horizontal && element.firstElementChild) {
      observer.observe(element.firstElementChild);
      if (element.lastElementChild !== element.firstElementChild)
        observer.observe(element.lastElementChild);
    }
    element.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", update);
    };
  }, [horizontal, contentKey, onMeasure]);
  return [viewport, edges];
}
