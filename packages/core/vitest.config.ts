import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@overreach/source"] },
  ssr: { resolve: { conditions: ["@overreach/source"] } },
  test: { include: ["test/**/*.test.ts"] },
});
