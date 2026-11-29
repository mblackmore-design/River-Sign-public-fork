// The Content-Disposition header for a file download. Its own module so a
// storage driver can use it without importing the storage facade.

export function buildContentDisposition(
  fileName: string,
  dispositionType: "attachment" | "inline" = "attachment",
): string {
  // Header values must be Latin-1, and the quoted fallback is safest as plain
  // ASCII. Browsers that understand filename* (all current ones) use the
  // UTF-8 name instead.
  // toWellFormed() swaps a lone surrogate for U+FFFD, since
  // encodeURIComponent throws on one.
  const wellFormedName = fileName.toWellFormed();
  const fallbackName = wellFormedName.replace(/[^\x20-\x7e]+|["\\]+/g, "_");
  const encodedName = encodeURIComponent(wellFormedName).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  return `${dispositionType}; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`;
}
