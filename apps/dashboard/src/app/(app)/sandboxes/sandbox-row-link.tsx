"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";

export function SandboxRowLink({
  href,
  className,
  children,
}: {
  href: string;
  className: string;
  children: ReactNode;
}) {
  const [prefetchEnabled, setPrefetchEnabled] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  function cancel() {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    setPrefetchEnabled(false);
  }
  function prefetch() {
    if (timer.current === undefined) timer.current = window.setTimeout(() => setPrefetchEnabled(true), 60);
  }
  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <Link
      href={href}
      className={className}
      prefetch={prefetchEnabled}
      onPointerMove={(event) => {
        if (event.pointerType !== "touch" && (event.movementX !== 0 || event.movementY !== 0)) prefetch();
      }}
      onPointerLeave={(event) => {
        if (document.activeElement !== event.currentTarget) cancel();
      }}
      onFocus={prefetch}
      onBlur={(event) => {
        if (!event.currentTarget.matches(":hover")) cancel();
      }}
    >
      {children}
    </Link>
  );
}
