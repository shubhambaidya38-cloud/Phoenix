import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

export const SITE_FAVICON_URL = "/assets/aistudio/your-study-avatar-512_1__3d5d9e59.webp";

interface LazyImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  fallbackText?: string;
  fallbackClassName?: string;
}

export function LazyImage({
  src,
  alt,
  className,
  fallbackText: _fallbackText,
  fallbackClassName,
  onError,
  onLoad,
  ...props
}: LazyImageProps) {
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(!src);

  useEffect(() => {
    setErrored(!src);
    setLoaded(false);
  }, [src]);

  const showFallback = errored || !src;

  return (
    <>
      {!loaded && !showFallback && (
        <div className={cn("absolute inset-0 bg-muted animate-pulse", className)} />
      )}
      <img
        src={showFallback ? SITE_FAVICON_URL : src}
        alt={alt}
        loading="lazy"
        onLoad={(e) => {
          setLoaded(true);
          onLoad?.(e);
        }}
        onError={(e) => {
          if (!showFallback) {
            setErrored(true);
            setLoaded(true);
          }
          onError?.(e);
        }}
        className={cn(
          "transition-opacity duration-500",
          loaded || showFallback ? "opacity-100" : "opacity-0",
          showFallback ? (fallbackClassName || className) : className,
        )}
        {...props}
      />
    </>
  );
}
