/** 内联 SVG 图标（统一 24 网格、描边线条风格）。不依赖任何图标库。 */

const wrap = (body: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const slash = `<path d="M4 4l16 16"/>`;

export const ICONS = {
  camera: wrap(
    '<path d="M4 9a2.5 2.5 0 0 1 2.5-2.5h1.6l1.1-1.7a1.5 1.5 0 0 1 1.25-.67h3.1a1.5 1.5 0 0 1 1.25.67l1.1 1.7h1.6A2.5 2.5 0 0 1 20 9v7.5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z"/><circle cx="12" cy="12.6" r="3.2"/>',
  ),
  cameraOff: wrap(
    `<path d="M4 9a2.5 2.5 0 0 1 2.5-2.5h1.6l1.1-1.7a1.5 1.5 0 0 1 1.25-.67h3.1a1.5 1.5 0 0 1 1.25.67l1.1 1.7h1.6A2.5 2.5 0 0 1 20 9v7.5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z"/>${slash}`,
  ),
  eye: wrap(
    '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.6"/>',
  ),
  eyeOff: wrap(
    `<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.6"/>${slash}`,
  ),
  upload: wrap(
    '<path d="M12 15.5V4"/><path d="M7.5 8.5 12 4l4.5 4.5"/><path d="M5 15v3.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V15"/>',
  ),
  tree: wrap(
    '<path d="M12 3l3.8 5.2h-2.1l3.3 4.8h-2.5l3.5 5.5H6l3.5-5.5H7l3.3-4.8H8.2z"/><path d="M12 18.5V21"/>',
  ),
  galaxy: wrap(
    '<circle cx="12" cy="12" r="2.1"/><path d="M12 3.5c4 0 5.6 4.4 3.3 7.1"/><path d="M20.5 12c0 4-4.4 5.6-7.1 3.3"/><path d="M12 20.5c-4 0-5.6-4.4-3.3-7.1"/><path d="M3.5 12c0-4 4.4-5.6 7.1-3.3"/>',
  ),
  burst: wrap(
    '<path d="M12 2.5v4.2M12 17.3v4.2M2.5 12h4.2M17.3 12h4.2M5.3 5.3l3 3M15.7 15.7l3 3M18.7 5.3l-3 3M8.3 15.7l-3 3"/><circle cx="12" cy="12" r="2.3"/>',
  ),
  replay: wrap('<path d="M4 12a8 8 0 1 0 2.6-5.9"/><path d="M4 4.5v4.2h4.2"/>'),
  music: wrap(
    '<path d="M9 18.5V6.3l10-2v12.2"/><circle cx="6.7" cy="18.5" r="2.4"/><circle cx="16.7" cy="16.5" r="2.4"/>',
  ),
  musicOff: wrap(
    `<path d="M9 18.5V6.3l10-2v12.2"/><circle cx="6.7" cy="18.5" r="2.4"/><circle cx="16.7" cy="16.5" r="2.4"/>${slash}`,
  ),
  screenshot: wrap(
    '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8"/><path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8"/><path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16"/><path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><circle cx="12" cy="12" r="3"/>',
  ),
  gauge: wrap(
    '<path d="M4.5 16.5a8 8 0 1 1 15 0"/><path d="M12 12.5l3.6-3.6"/><circle cx="12" cy="12.8" r="1.2"/>',
  ),
  help: wrap(
    '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.6 2.3c-.8.4-1.2.9-1.2 1.8"/><path d="M12 17h.01"/>',
  ),
  close: wrap('<path d="M6 6l12 12M18 6 6 18"/>'),
  skip: wrap('<path d="M6 5l8 7-8 7z"/><path d="M17.5 5v14"/>'),
  fist: wrap(
    '<path d="M7 12V7.6a1.5 1.5 0 0 1 3 0V11"/><path d="M10 11V6.2a1.5 1.5 0 0 1 3 0V11"/><path d="M13 11V7a1.5 1.5 0 0 1 3 0v4.6"/><path d="M16 11.6v-1a1.5 1.5 0 0 1 3 0v4.9a5.6 5.6 0 0 1-5.6 5.6h-2.2a5 5 0 0 1-3.8-1.8l-2.3-2.8a1.6 1.6 0 0 1 2.4-2.1L8.5 15"/>',
  ),
  palm: wrap(
    '<path d="M8 12.5V6a1.4 1.4 0 0 1 2.8 0v5"/><path d="M10.8 11V4.6a1.4 1.4 0 0 1 2.8 0V11"/><path d="M13.6 11V6a1.4 1.4 0 0 1 2.8 0v7"/><path d="M16.4 10.2a1.4 1.4 0 0 1 2.8.4v3.9a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-4.6-2.2l-2.1-2.6a1.6 1.6 0 0 1 2.4-2.1l1.3 1.2"/>',
  ),
  pinch: wrap(
    '<path d="M8.6 20.2A8.5 8.5 0 0 1 3.5 12"/><path d="M15.4 20.2A8.5 8.5 0 0 0 20.5 12"/><circle cx="12" cy="10" r="2.3"/><path d="M12 3.6v3.4M9.6 5.4 12 3.6l2.4 1.8"/>',
  ),
  pinchZoom: wrap(
    '<path d="M9.5 12H3.8"/><path d="M6.3 9.5 3.8 12l2.5 2.5"/><path d="M14.5 12h5.7"/><path d="M17.7 9.5 20.2 12l-2.5 2.5"/>',
  ),
  orbit: wrap(
    '<path d="M3.6 12a8.4 8.4 0 0 1 14.5-5.8"/><path d="M18.6 3.6v3.7h-3.7"/><path d="M20.4 12a8.4 8.4 0 0 1-14.5 5.8"/><path d="M5.4 20.4v-3.7h3.7"/>',
  ),
  wave: wrap(
    '<path d="M2.5 9c2.3-2.2 4.5-2.2 6.8 0s4.5 2.2 6.8 0 4.4-2.2 5.4-.6"/><path d="M2.5 15c2.3-2.2 4.5-2.2 6.8 0s4.5 2.2 6.8 0 4.4-2.2 5.4-.6"/>',
  ),
} as const;
