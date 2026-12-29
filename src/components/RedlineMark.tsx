export function RedlineMark({
  compact = false,
  tone = 'dark',
}: {
  compact?: boolean;
  tone?: 'dark' | 'light';
}) {
  const labelColor = tone === 'light' ? 'text-white' : 'text-[#1B1E24]';
  return (
    <span className="inline-flex shrink-0 items-center gap-3 whitespace-nowrap">
      <span
        aria-hidden="true"
        className="relative inline-flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-[#D91E2A]"
      >
        <span className="absolute -right-2 top-1/2 h-[2px] w-9 -rotate-[32deg] bg-[#FCFBF8]/90" />
        <span className="absolute -right-3 top-[60%] h-[2px] w-9 -rotate-[32deg] bg-[#FCFBF8]/35" />
      </span>
      <span
        className={`${compact ? 'text-base' : 'text-[17px]'} ${labelColor} font-semibold tracking-[-0.02em]`}
      >
        Redline
      </span>
    </span>
  );
}
