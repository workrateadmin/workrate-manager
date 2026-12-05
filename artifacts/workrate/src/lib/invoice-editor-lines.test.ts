import { describe, expect, it } from "vitest";
import { invoiceEditorLines } from "./invoice-editor-lines";

describe("converted invoice editor lines", () => {
  it("assigns independent row identities without changing saved prices or specification", () => {
    const source = [
      { description: "Gates 2.6m x 1.8m", quantity: 1, unitPrice: 500, lineTotal: 500 },
      { description: "Painted white", quantity: 2, unitPrice: 30, lineTotal: 60 },
    ];
    const rows = invoiceEditorLines(source);
    expect(new Set(rows.map(row => row.id)).size).toBe(2);
    expect(rows.map(({ id, ...line }) => line)).toEqual(source);
    const edited = rows.map(row => row.id === rows[0].id ? { ...row, description: "Updated gates" } : row);
    expect(edited[1].description).toBe("Painted white");
  });
  it("retains existing IDs and avoids duplicate row identifiers", () => {
    const rows = invoiceEditorLines([{ id: "saved" }, { id: "saved" }, {}]);
    expect(rows[0].id).toBe("saved");
    expect(new Set(rows.map(row => row.id)).size).toBe(3);
  });
});
