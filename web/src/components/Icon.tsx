const PATHS: Record<string, string> = {
  pipeline: 'M2 3h3.5v10H2zM6.25 3h3.5v6h-3.5zM10.5 3H14v8h-3.5z',
  enquiries: 'M3 3.5h10M3 8h10M3 12.5h6',
  procurement: 'M2.5 5.5L8 3l5.5 2.5v5L8 13l-5.5-2.5zM2.5 5.5L8 8m0 0l5.5-2.5M8 8v5',
  estimation: 'M3 13V9M7 13V5M11 13V7M14 13H2',
  quotation: 'M4 2h5.5L13 5.5V14H4zM9 2v4h4M6 9h5M6 11.5h5',
  price: 'M2 12l3.5-4 3 2.5L14 4M10.5 4H14v3.5',
  approvals: 'M3 8.5l3 3L13 4.5',
  admin: 'M8 2l5 2v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6V4z',
  reports: 'M3 2.5h10v11H3zM5.5 10.5l2-2.5 1.5 1.5 2-3',
  search: 'M7 12a5 5 0 100-10 5 5 0 000 10zM14 14l-3.5-3.5',
  menu: 'M2.5 4h11M2.5 8h11M2.5 12h11',
  close: 'M3.5 3.5l9 9M12.5 3.5l-9 9',
  plus: 'M8 3v10M3 8h10',
  chevron: 'M6 3.5L10.5 8 6 12.5',
  download: 'M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10',
  alert: 'M8 2.5l6 10.5H2zM8 7v3M8 11.5v.5',
  ticket: 'M2 4.5h12v2a1.5 1.5 0 000 3v2H2v-2a1.5 1.5 0 000-3zM10 4.5v7',
  contract: 'M4 2h8v12H4zM6 5h4M6 7.5h4M6 10h2',
  key: 'M10 9.5a3 3 0 10-2.9-2.2L2.5 11.9V13.5h2v-1.5h1.5v-1.5h1.4l1.2-1.2A3 3 0 0010 9.5zM10.75 6.25h.01',
  book: 'M3 3h4.5A1.5 1.5 0 019 4.5V14a1.5 1.5 0 00-1.5-1.5H3zM13 3H10.5A1.5 1.5 0 009 4.5V14a1.5 1.5 0 011.5-1.5H13z',
  clock: 'M8 14A6 6 0 108 2a6 6 0 000 12zM8 5v3.5l2.5 1.5',
};

export function Icon({ name, size = 16 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name] ?? PATHS.enquiries} />
    </svg>
  );
}
