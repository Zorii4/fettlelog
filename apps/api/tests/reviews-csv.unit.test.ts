import { describe, expect, it } from "vitest";
import { parseReviewsCsv } from "../src/imports/reviews-csv.js";
const header = "review_id,product_id,date,rating,text,pros,cons";
const csv = (body: string) => new TextEncoder().encode(`${header}\n${body}`);
describe("canonical reviews CSV", () => {
  it("accepts BOM, semicolon, leading zeros, date and rating-only", () => {
    const bytes = new TextEncoder().encode(
      "\ufeffreview_id;product_id;date;rating;text;pros;cons\n001;0003;2026-01-15;5;;;\n002;0003;2026-01-16T12:30:00+03:00;;  Text  ;;",
    );
    const result = parseReviewsCsv(bytes);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]?.review).toMatchObject({
      externalId: "001",
      productExternalId: "0003",
      rating: 5,
      body: "",
      publicationKind: "date",
      publicationDate: "2026-01-15",
    });
    expect(result.rows[1]?.review).toMatchObject({
      publishedAt: "2026-01-16T09:30:00.000Z",
      body: "  Text  ",
      publicationKind: "datetime",
      publicationDate: null,
    });
  });
  it("rejects invalid rows and conflicting IDs without losing valid records", () => {
    const result = parseReviewsCsv(
      csv(
        "1,p,2026-01-01,5,,,\n1,p,2026-01-01,5,,,\n2,p,2026-02-30,5,,,\n3,p,2026-01-01,6,,,\n4,p,2026-01-01,,,,\n5,p,2026-01-01,,A,,\n5,p,2026-01-01,,B,,\n6,p,0000-01-01,1,,,",
      ),
    );
    expect(result.rows.map((r) => r.review.externalId)).toEqual(["1"]);
    expect(result.duplicates).toBe(1);
    expect(result.errors.map((e) => e.reason)).toEqual([
      "invalid_date",
      "invalid_rating",
      "required_fields",
      "conflicting_id",
      "conflicting_id",
      "invalid_date",
    ]);
  });
  it("rejects malformed headers and UTF-8", () => {
    expect(() => parseReviewsCsv(csv('"broken'))).toThrow("invalid_csv");
    expect(() => parseReviewsCsv(new Uint8Array([255]))).toThrow(
      "invalid_encoding",
    );
    expect(() =>
      parseReviewsCsv(new TextEncoder().encode("wrong,header\na,b")),
    ).toThrow("invalid_headers");
  });
});
