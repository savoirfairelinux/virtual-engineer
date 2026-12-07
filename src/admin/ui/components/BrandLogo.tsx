import logoUrl from "../brand/virtual-engineer-logo.svg";
import logoWhiteUrl from "../brand/virtual-engineer-logo-white.svg";

// viewBox of the cropped brand lockup (726 × 223).
const LOGO_ASPECT = 726 / 223;

/** Brand lockup; global.css shows the variant matching the active theme. */
export function BrandLogo({ height }: { height: number }) {
  const width = Math.round(height * LOGO_ASPECT);
  return (
    <span role="img" aria-label="Virtual Engineer" style={{ display: "inline-flex", flex: "none" }}>
      <img className="brand-logo brand-logo-light" src={logoUrl} width={width} height={height} alt="" />
      <img className="brand-logo brand-logo-dark" src={logoWhiteUrl} width={width} height={height} alt="" />
    </span>
  );
}
