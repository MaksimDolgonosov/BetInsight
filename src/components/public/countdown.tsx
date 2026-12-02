"use client";

import { Timer } from "lucide-react";
import { useEffect, useState } from "react";

export function Countdown({ at, started }: { at: string; started: string }) {
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    const timer = window.setInterval(update, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const urgent = now != null && new Date(at).getTime() - now < 12 * 60 * 60 * 1000;
  return (
    <span className={`inline-flex min-w-[4.5rem] items-center gap-1.5 text-[14px] font-semibold tabular-nums ${urgent ? "text-[var(--bi-accent)]" : "text-[var(--bi-text-2)]"}`}>
      <Timer className="size-3.5" />
      {now == null ? "\u2014" : remaining(at, started, now)}
    </span>
  );
}

function remaining(at: string, started: string, now: number) {
  const minutes = Math.round((new Date(at).getTime() - now) / 60000);
  if (minutes <= 0) return started;
  if (minutes < 60) return `${minutes}м`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}ч ${minutes % 60}м`;
  const days = Math.floor(hours / 24);
  return `${days}д ${hours % 24}ч`;
}
