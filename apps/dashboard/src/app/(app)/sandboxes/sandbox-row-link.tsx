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
    setPrefetchEnabled(false);
  }
  function prefetch() {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setPrefetchEnabled(true), 60);
  }
  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <Link
      href={href}
      className={className}
      prefetch={prefetchEnabled}
      onMouseEnter={prefetch}
      onMouseLeave={(event) => {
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
