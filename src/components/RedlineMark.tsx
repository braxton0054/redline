export function RedlineMark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-3 whitespace-nowrap shrink-0">
      <span aria-hidden="true" className="inline-block h-[3px] w-7 bg-[#D91E2A] shrink-0" />
      <span
        className={
          compact
            ? 'text-base font-semibold tracking-tight text-[#1F2937]'
            : 'text-lg font-semibold tracking-tight text-[#1F2937]'
        }
      >
        Redline
      </span>
    </span>
  );
}
