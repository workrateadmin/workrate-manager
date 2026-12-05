/** Quotes do not require line IDs; the invoice editor does for row updates. */
export function invoiceEditorLines<T extends { id?: string }>(lines: T[]): Array<T & { id: string }> {
  const used = new Set<string>();
  return lines.map((line, index) => {
    let id = line.id || `invoice-line-${index}`;
    while (used.has(id)) id += "-row";
    used.add(id);
    return { ...line, id };
  });
}
