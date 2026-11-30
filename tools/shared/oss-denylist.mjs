// The one list of naming that must never appear in the core workspace or in anything built from
// it (ARC-051, ARC-057). The OSS-only check scans the sources with it (Story 1.13); the package
// check scans the built tarballs with it (Story 1.14, AC2). This file and the OSS-only check are the
// only places that spell the words out.
export const forbiddenWords = /\b(enterprise|commercial)\b/i;

// Locations of the private ee side. A published package must not point at any of them (ARC-006,
// LIC-004).
export const forbiddenPathPattern =
  /\b(libs\/ee|apps-ee|infrastructure\/ee|tools\/ee|edition:ee)\b/;
