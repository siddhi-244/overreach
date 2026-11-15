"use client";

import { useEffect, useRef } from "react";
import styles from "./site.module.css";

/**
 * A recorded incident replay, muted and looping. With reduced motion requested it stays on its
 * poster frame and shows the controls instead.
 */
export function HeroReplay({ src, poster, label }: { src: string; poster: string; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => {
      if (reduce.matches) {
        video.pause();
        video.controls = true;
      } else {
        video.controls = false;
        void video.play().catch(() => (video.controls = true));
      }
    };
    apply();
    reduce.addEventListener("change", apply);
    return () => reduce.removeEventListener("change", apply);
  }, []);
  return (
    <video
      ref={ref}
      className={styles.heroVideo}
      src={src}
      poster={poster}
      muted
      loop
      playsInline
      preload="metadata"
      aria-label={label}
    />
  );
}
