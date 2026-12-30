---
root: false
targets:
  - "*"
globs:
  - "entrypoints/content.ts"
description: Patterns used in the content script
---

# Content Script

## Async Initialization

Content script uses MutationObserver pattern when target elements aren't immediately available.
This is because AWS console uses dynamic rendering.
