"use client";

import { type ReactNode, useEffect, useState } from "react";
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { isSubmitShortcut } from "@/lib/shortcut";

export function useLaunchViewport(sheet = false) {
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !content) return;
    const phone = matchMedia("(width < 640px)");
    const fit = () => {
      const keyboard = phone.matches && viewport.scale === 1 && viewport.height < window.innerHeight;
      if (keyboard && sheet) {
        content.style.maxHeight = `${viewport.height * 0.85}px`;
        content.style.bottom = `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px`;
      } else if (keyboard) {
        content.style.height = `${viewport.height}px`;
        content.style.top = `${viewport.offsetTop + viewport.height / 2}px`;
      } else {
        for (const property of ["height", "top", "max-height", "bottom"]) content.style.removeProperty(property);
      }
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, [content, sheet]);
  return setContent;
}

export function LaunchDialogContent({ children }: { children: ReactNode }) {
  const dialog = useLaunchViewport();
  return (
    <DialogContent
      ref={dialog}
      className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-y-auto overscroll-contain rounded-xl p-0 sm:max-w-[760px] max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:rounded-none [&_[data-slot=dialog-close]]:pointer-coarse:grid [&_[data-slot=dialog-close]]:pointer-coarse:size-11 [&_[data-slot=dialog-close]]:pointer-coarse:place-items-center"
      onKeyDownCapture={(event) => {
        if (!isSubmitShortcut(event.nativeEvent)) return;
        const send = event.currentTarget.querySelector<HTMLButtonElement>("[data-launch-send]");
        if (!send) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) send.click();
      }}
      onOpenAutoFocus={(event) => {
        const task = (event.target as HTMLElement | null)?.querySelector<HTMLElement>('textarea[name="prompt"]');
        if (!task) return;
        event.preventDefault();
        task.focus();
      }}
    >
      {children}
    </DialogContent>
  );
}

export function LaunchDialogHeader({ title, description }: { title: ReactNode; description: ReactNode }) {
  return (
    <DialogHeader className="border-b px-5 py-3.5 pr-12 text-left">
      <DialogTitle className="break-words text-[15px] font-semibold">{title}</DialogTitle>
      <DialogDescription className="sr-only">{description}</DialogDescription>
    </DialogHeader>
  );
}
