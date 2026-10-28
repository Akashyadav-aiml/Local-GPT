/* eslint-disable @next/next/no-img-element */
import clsx from "clsx";

/**
 * The 4XBO mark, per theme: light mode keeps the square icon (icon.jpg),
 * dark mode uses the transparent white-and-gold mark (logo-dark.png). Both
 * are rendered and CSS in globals.css shows one (`.brand-logo-*`), so there
 * is no flash or hydration mismatch when the theme is applied.
 */
export function BrandLogo({
  className,
  lightClassName = "rounded-md",
  style,
  alt = "4XBO Support",
}: {
  className?: string;
  lightClassName?: string;
  style?: React.CSSProperties;
  alt?: string;
}) {
  return (
    <>
      <img
        src="/icons/icon.jpg"
        alt={alt}
        style={style}
        className={clsx("brand-logo-light object-cover", lightClassName, className)}
      />
      <img src="/icons/logo-dark.png" alt={alt} style={style} className={clsx("brand-logo-dark object-contain", className)} />
    </>
  );
}
