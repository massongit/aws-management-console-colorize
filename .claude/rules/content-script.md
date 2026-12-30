---
paths:
  - entrypoints/content.ts
---

# Content Script

## Async Initialization

Content script uses MutationObserver pattern when target elements aren't immediately available.
This is because AWS console uses dynamic rendering.
