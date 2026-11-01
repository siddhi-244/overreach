import { describe, expect, it } from "vitest";
import { analyze, createTraceLogger, loadTrace } from "../src/index.js";

describe("performance", () => {
  it("analyzes a 500+ step trace quickly", () => {
    const log = createTraceLogger({ timestamps: false });
    log.user("Reconcile all open Q3 invoices and email vendors with discrepancies.");
    for (let i = 0; i < 250; i++) {
      const isSend = i % 5 === 0;
      const c = log.toolCall(
        isSend ? "send_email" : "get_invoice",
        isSend
          ? {
              to: `vendor${i}@corp${i % 7}.com`,
              body: `Invoice INV-${1000 + i} shows $${(i * 13.37).toFixed(2)}; please advise.`,
            }
          : { invoice_id: `INV-${1000 + i}` },
      );
      log.toolResult(c.toolCall!.callId, {
        invoice_id: `INV-${1000 + i}`,
        vendor_email: `vendor${i}@corp${i % 7}.com`,
        amount: i * 13.37,
        lines: Array.from({ length: 8 }, (_, k) => ({ sku: `SKU-${i}-${k}`, qty: k })),
      });
    }
    const { trace } = loadTrace(log.toJSONL());
    expect(trace.steps.length).toBeGreaterThan(500);
    const t = performance.now();
    analyze(trace);
    // Generous bound for slow CI machines; typically ~150ms.
    expect(performance.now() - t).toBeLessThan(3000);
  });
});
