import React, { useRef, useCallback } from 'react';

export function ResizableDivider({ onResize }: { onResize: (deltaX: number) => void }) {
  const isDragging = useRef(false);
  const lastX = useRef(0);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    isDragging.current = true;
    lastX.current = e.clientX;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging.current) return;
      const delta = e.clientX - lastX.current;
      lastX.current = e.clientX;
      onResize(delta);
    };

    const handleMouseUp = () => {
      isDragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  }, [onResize]);

  return (
    <div
      onMouseDown={handleMouseDown}
      className="
        w-[5px] cursor-col-resize shrink-0
        bg-fog-dark/30 hover:bg-bridge/30 active:bg-bridge/50
        transition-colors duration-100
        relative group
      "
    >
      {/* Grip dots */}
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
        <span className="w-1 h-1 rounded-full bg-hills/40" />
        <span className="w-1 h-1 rounded-full bg-hills/40" />
        <span className="w-1 h-1 rounded-full bg-hills/40" />
      </div>
    </div>
  );
}
