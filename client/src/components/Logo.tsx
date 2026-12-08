import { Link } from 'react-router-dom';

export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="12" cy="18" r="8" fill="#D9FF63" />
      <rect x="18.5" y="6" width="9" height="9" rx="1.8" fill="#F4F5EF" transform="rotate(18 23 10.5)" />
    </svg>
  );
}

export function Logo({ to = '/' }: { to?: string }) {
  return (
    <Link to={to} className="inline-flex items-center gap-2.5 font-extrabold tracking-tight text-ink" aria-label="BUMP CLUB home">
      <LogoMark />
      <span className="text-[15px] tracking-[0.08em]">BUMP CLUB</span>
    </Link>
  );
}
